//! Host-state snapshot for `poracode-cli backup`.
//!
//! A backup is a plain directory: the host state artifacts present under the
//! owned root are copied byte for byte and described by a SHA-256 manifest.
//! The command never opens the SQLite database, so the copy is only a
//! consistent snapshot while no host owner is running. A live owner (per
//! `status`) is refused unless `--allow-live` is passed, and even then the
//! copy is best effort: the database, its copied WAL/SHM pair, and the
//! settings files can change mid-copy. Symlinked artifacts are refused rather
//! than followed, the destination must stay outside the owned root, and, on
//! Unix, the backup directory and every written file are owner-only.

use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::args::BackupOptions;
use crate::status::{OwnerState, default_host_root, host_root_id_hex, inspect};

/// Manifest written beside the copied artifacts.
pub const BACKUP_MANIFEST_FILE: &str = "backup-manifest.json";
/// Manifest format version.
pub const BACKUP_MANIFEST_VERSION: u64 = 1;
/// Host state artifacts captured by `backup`, in manifest order.
pub const HOST_STATE_ARTIFACTS: [&str; 6] = [
    "state.sqlite",
    "state.sqlite-wal",
    "state.sqlite-shm",
    ".host-fencing-epoch",
    "remote-access-auth.json",
    "shared-settings.json",
];

/// Bytes read per hash/copy chunk.
const HASH_CHUNK_BYTES: usize = 128 * 1024;

/// One copied file as recorded in the manifest.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupFile {
    /// Artifact filename relative to the backup directory.
    pub name: String,
    /// Copied byte count.
    pub size_bytes: u64,
    /// Lowercase hex SHA-256 of the copied bytes.
    pub sha256: String,
}

/// `backup-manifest.json` content.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupManifest {
    /// Manifest format version.
    pub version: u64,
    /// Capture time as an ISO-8601 UTC timestamp.
    pub created_at: String,
    /// SHA-256 of the canonical source root path, matching `poracode-hostd`.
    pub host_root_id: String,
    /// Copied artifacts in [`HOST_STATE_ARTIFACTS`] order.
    pub files: Vec<BackupFile>,
}

/// Create a backup of `root` under `out` and return its manifest.
///
/// `out` must be absent or an empty directory outside `root`. Only artifacts
/// that exist are copied; a root without any host state artifacts or with a
/// live owner (unless `allow_live`) is refused.
pub fn create(root: &Path, out: &Path, allow_live: bool) -> Result<BackupManifest, String> {
    if !root.is_dir() {
        return Err(format!(
            "host root {} does not exist or is not a directory",
            root.display()
        ));
    }
    if !allow_live {
        refuse_live_owner(root)?;
    }
    let artifacts = present_artifacts(root)?;
    if artifacts.is_empty() {
        return Err(format!(
            "no host state artifacts found in {}; expected one of {}",
            root.display(),
            HOST_STATE_ARTIFACTS.join(", ")
        ));
    }
    prepare_destination(root, out)?;

    let mut files = Vec::with_capacity(artifacts.len());
    for name in artifacts {
        let source = root.join(name);
        let destination = out.join(name);
        files.push(copy_and_hash(&source, &destination)?);
    }

    let manifest = BackupManifest {
        version: BACKUP_MANIFEST_VERSION,
        created_at: now_iso8601(),
        host_root_id: host_root_id_hex(root),
        files,
    };
    let manifest_path = out.join(BACKUP_MANIFEST_FILE);
    let mut text = serde_json::to_string_pretty(&manifest)
        .map_err(|error| format!("could not serialize the backup manifest: {error}"))?;
    text.push('\n');
    let mut manifest_file = create_private_file(&manifest_path)?;
    manifest_file
        .write_all(text.as_bytes())
        .and_then(|()| manifest_file.flush())
        .map_err(|error| format!("could not write {}: {error}", manifest_path.display()))?;
    restrict_file_to_owner(&manifest_path)?;
    Ok(manifest)
}

fn refuse_live_owner(root: &Path) -> Result<(), String> {
    let status = inspect(root);
    if status.owner != OwnerState::Live {
        return Ok(());
    }
    let pid = status
        .pid
        .map_or_else(|| "unknown".to_owned(), |pid| pid.to_string());
    Err(format!(
        "host root {} is owned by a live host process (pid {pid}); a raw file copy is not a consistent snapshot while the owner is running. Stop the host and retry, or pass --allow-live to copy anyway",
        root.display()
    ))
}

fn present_artifacts(root: &Path) -> Result<Vec<&'static str>, String> {
    let mut present = Vec::new();
    for name in HOST_STATE_ARTIFACTS {
        let path = root.join(name);
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(format!(
                    "host state artifact {} is a symbolic link; refusing to follow it",
                    path.display()
                ));
            }
            Ok(metadata) if metadata.is_file() => present.push(name),
            Ok(_) => {
                return Err(format!(
                    "host state artifact {} is not a regular file",
                    path.display()
                ));
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => {
                return Err(format!(
                    "could not inspect host state artifact {}: {error}",
                    path.display()
                ));
            }
        }
    }
    Ok(present)
}

fn prepare_destination(root: &Path, out: &Path) -> Result<(), String> {
    let canonical_root = fs::canonicalize(root)
        .map_err(|error| format!("could not resolve host root {}: {error}", root.display()))?;
    if resolve_for_comparison(out).starts_with(&canonical_root) {
        return Err(format!(
            "backup destination {} resolves inside the host root {}; choose a directory outside it",
            out.display(),
            root.display()
        ));
    }
    match fs::metadata(out) {
        Ok(metadata) if !metadata.is_dir() => {
            return Err(format!(
                "backup destination {} is not a directory",
                out.display()
            ));
        }
        Ok(_) => {
            let mut entries = fs::read_dir(out)
                .map_err(|error| {
                    format!(
                        "could not inspect backup destination {}: {error}",
                        out.display()
                    )
                })?
                .peekable();
            if entries.peek().is_some() {
                return Err(format!(
                    "backup destination {} already exists and is not empty",
                    out.display()
                ));
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            fs::create_dir_all(out).map_err(|error| {
                format!(
                    "could not create backup destination {}: {error}",
                    out.display()
                )
            })?;
        }
        Err(error) => {
            return Err(format!(
                "could not inspect backup destination {}: {error}",
                out.display()
            ));
        }
    }
    restrict_directory_to_owner(out)
}

/// Resolve `path` for containment checks, including components that do not
/// exist yet, by canonicalizing the deepest existing ancestor.
fn resolve_for_comparison(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    let mut prefix = absolute.as_path();
    let mut missing: Vec<OsString> = Vec::new();
    loop {
        if let Ok(canonical) = fs::canonicalize(prefix) {
            let mut resolved = canonical;
            for name in missing.iter().rev() {
                resolved.push(name);
            }
            return resolved;
        }
        let (Some(name), Some(parent)) = (prefix.file_name(), prefix.parent()) else {
            return absolute;
        };
        missing.push(name.to_os_string());
        prefix = parent;
    }
}

#[cfg(unix)]
fn restrict_directory_to_owner(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|error| {
        format!(
            "could not set owner-only permissions on backup destination {}: {error}",
            path.display()
        )
    })
}

#[cfg(not(unix))]
fn restrict_directory_to_owner(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(unix)]
fn restrict_file_to_owner(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|error| {
        format!(
            "could not set owner-only permissions on {}: {error}",
            path.display()
        )
    })
}

#[cfg(not(unix))]
fn restrict_file_to_owner(_path: &Path) -> Result<(), String> {
    Ok(())
}

/// Create a new file that only the owner can read or write on Unix.
fn create_private_file(path: &Path) -> Result<File, String> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(path)
        .map_err(|error| format!("could not write {}: {error}", path.display()))
}

fn copy_and_hash(source: &Path, destination: &Path) -> Result<BackupFile, String> {
    let name = source
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .ok_or_else(|| format!("host state artifact {} has no filename", source.display()))?;
    let mut input = File::open(source)
        .map_err(|error| format!("could not read {}: {error}", source.display()))?;
    let mut output = create_private_file(destination)?;
    let mut hasher = Sha256::new();
    let mut size_bytes = 0u64;
    let mut buffer = vec![0u8; HASH_CHUNK_BYTES];
    loop {
        let read = input
            .read(&mut buffer)
            .map_err(|error| format!("could not read {}: {error}", source.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        output
            .write_all(&buffer[..read])
            .map_err(|error| format!("could not write {}: {error}", destination.display()))?;
        size_bytes += read as u64;
    }
    output
        .flush()
        .map_err(|error| format!("could not write {}: {error}", destination.display()))?;
    restrict_file_to_owner(destination)?;
    Ok(BackupFile {
        name,
        size_bytes,
        sha256: hex_digest(hasher.finalize()),
    })
}

pub(crate) fn hex_digest(digest: impl AsRef<[u8]>) -> String {
    let mut hex = String::with_capacity(64);
    for &byte in digest.as_ref() {
        use std::fmt::Write;
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

pub(crate) fn now_iso8601() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0);
    format_iso8601(millis)
}

fn format_iso8601(epoch_ms: i64) -> String {
    let seconds = epoch_ms.div_euclid(1000);
    let millis = epoch_ms.rem_euclid(1000);
    let days = seconds.div_euclid(86_400);
    let day_seconds = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = day_seconds / 3600;
    let minute = (day_seconds % 3600) / 60;
    let second = day_seconds % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn civil_from_days(days_since_epoch: i64) -> (i64, i64, i64) {
    // Howard Hinnant's civil_from_days.
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { y + 1 } else { y }, month, day)
}

fn render_text(out: &Path, manifest: &BackupManifest) -> String {
    let mut lines = vec![
        format!("backup: {}", out.display()),
        format!("version: {}", manifest.version),
        format!("createdAt: {}", manifest.created_at),
        format!("hostRootId: {}", manifest.host_root_id),
    ];
    for file in &manifest.files {
        lines.push(format!(
            "{}: {} bytes sha256:{}",
            file.name, file.size_bytes, file.sha256
        ));
    }
    let mut text = lines.join("\n");
    text.push('\n');
    text
}

/// Run `backup` and print its manifest.
pub fn run(options: &BackupOptions) -> i32 {
    let root = options.root.clone().unwrap_or_else(default_host_root);
    let out: PathBuf = options.out.clone();
    match create(&root, &out, options.allow_live) {
        Ok(manifest) => {
            if options.json {
                match serde_json::to_string_pretty(&manifest) {
                    Ok(text) => println!("{text}"),
                    Err(error) => {
                        eprintln!("poracode-cli: could not serialize backup manifest: {error}");
                        return 1;
                    }
                }
            } else {
                print!("{}", render_text(&out, &manifest));
            }
            0
        }
        Err(error) => {
            eprintln!("poracode-cli: {error}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    #[test]
    fn sha256_hex_matches_known_digests() {
        assert_eq!(
            hex_digest(Sha256::digest(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            hex_digest(Sha256::digest(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn iso8601_formats_epoch_milliseconds() {
        assert_eq!(format_iso8601(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            format_iso8601(1_700_000_000_123),
            "2023-11-14T22:13:20.123Z"
        );
    }

    #[test]
    fn create_copies_present_artifacts_and_hashes_them() {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::write(root.path().join("state.sqlite"), b"db-bytes").expect("write database");
        std::fs::write(root.path().join("shared-settings.json"), b"{}").expect("write settings");
        let parent = tempfile::tempdir().expect("tempdir");
        let out = parent.path().join("backup");

        let manifest = create(root.path(), &out, false).expect("create backup");
        assert_eq!(manifest.version, BACKUP_MANIFEST_VERSION);
        assert_eq!(manifest.host_root_id, host_root_id_hex(root.path()));
        assert_eq!(
            manifest
                .files
                .iter()
                .map(|file| file.name.as_str())
                .collect::<Vec<_>>(),
            vec!["state.sqlite", "shared-settings.json"]
        );
        assert_eq!(manifest.files[0].size_bytes, 8);
        assert_eq!(
            manifest.files[0].sha256,
            hex_digest(Sha256::digest(b"db-bytes"))
        );
        assert_eq!(
            std::fs::read(out.join("state.sqlite")).expect("copied bytes"),
            b"db-bytes"
        );
        let written = std::fs::read_to_string(out.join(BACKUP_MANIFEST_FILE)).expect("manifest");
        let value: serde_json::Value = serde_json::from_str(&written).expect("manifest JSON");
        assert_eq!(value["version"].as_u64(), Some(BACKUP_MANIFEST_VERSION));
    }

    #[test]
    fn create_accepts_an_existing_empty_destination() {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::write(root.path().join(".host-fencing-epoch"), "3\n").expect("write epoch");
        let parent = tempfile::tempdir().expect("tempdir");
        let out = parent.path().join("empty");
        std::fs::create_dir_all(&out).expect("create empty destination");

        let manifest = create(root.path(), &out, false).expect("create backup");
        assert_eq!(manifest.files.len(), 1);
    }

    #[test]
    fn create_refuses_a_non_empty_destination() {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::write(root.path().join("state.sqlite"), b"db").expect("write database");
        let out = tempfile::tempdir().expect("tempdir");
        std::fs::write(out.path().join("keep.txt"), b"keep").expect("write destination file");

        let error = create(root.path(), out.path(), false).expect_err("non-empty destination");
        assert!(error.contains("not empty"), "{error}");
        assert_eq!(
            std::fs::read(out.path().join("keep.txt")).expect("kept bytes"),
            b"keep"
        );
        assert!(!out.path().join(BACKUP_MANIFEST_FILE).exists());
        assert!(!out.path().join("state.sqlite").exists());
    }

    #[test]
    fn create_refuses_a_root_without_host_state() {
        let root = tempfile::tempdir().expect("tempdir");
        let parent = tempfile::tempdir().expect("tempdir");
        let error =
            create(root.path(), &parent.path().join("backup"), false).expect_err("empty root");
        assert!(error.contains("no host state artifacts"), "{error}");
    }

    #[test]
    fn create_refuses_a_destination_inside_the_root() {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::write(root.path().join("state.sqlite"), b"db").expect("write database");
        let out = root.path().join("backup");

        let error = create(root.path(), &out, false).expect_err("destination inside root");
        assert!(error.contains("inside the host root"), "{error}");
        assert!(!out.exists(), "destination must not be created");
    }

    #[test]
    fn create_refuses_a_live_owner_unless_allowed() {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::write(root.path().join("state.sqlite"), b"db").expect("write database");
        std::fs::write(
            root.path().join(crate::status::OWNER_JSON_FILE),
            format!(
                r#"{{"formatVersion":1,"fencingEpoch":1,"pid":{},"startedAtMs":1}}"#,
                std::process::id()
            ),
        )
        .expect("write owner record");
        let parent = tempfile::tempdir().expect("tempdir");
        let out = parent.path().join("backup");

        let error = create(root.path(), &out, false).expect_err("live owner");
        assert!(error.contains("live host process"), "{error}");
        assert!(error.contains("--allow-live"), "{error}");
        assert!(!out.exists(), "destination must not be created");

        let manifest = create(root.path(), &out, true).expect("allow live copy");
        assert_eq!(manifest.files.len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn create_refuses_symlinked_artifacts() {
        let root = tempfile::tempdir().expect("tempdir");
        let external = tempfile::tempdir().expect("tempdir");
        let secret = external.path().join("secret");
        std::fs::write(&secret, b"outside-root").expect("write external file");
        std::os::unix::fs::symlink(&secret, root.path().join("state.sqlite"))
            .expect("symlink artifact");
        let parent = tempfile::tempdir().expect("tempdir");
        let out = parent.path().join("backup");

        let error = create(root.path(), &out, false).expect_err("symlinked artifact");
        assert!(error.contains("symbolic link"), "{error}");
        assert!(!out.exists(), "destination must not be created");
    }

    #[cfg(unix)]
    #[test]
    fn create_restricts_backup_output_to_the_owner() {
        use std::os::unix::fs::PermissionsExt;

        fn mode(path: &Path) -> u32 {
            fs::metadata(path).expect("metadata").permissions().mode() & 0o777
        }

        let root = tempfile::tempdir().expect("tempdir");
        std::fs::write(root.path().join("state.sqlite"), b"db").expect("write database");
        std::fs::write(root.path().join("remote-access-auth.json"), b"{}").expect("write auth");
        let parent = tempfile::tempdir().expect("tempdir");
        let out = parent.path().join("backup");

        create(root.path(), &out, false).expect("create backup");
        assert_eq!(mode(&out), 0o700, "backup directory must be owner-only");
        assert_eq!(
            mode(&out.join("state.sqlite")),
            0o600,
            "copied artifacts must be owner-only"
        );
        assert_eq!(
            mode(&out.join("remote-access-auth.json")),
            0o600,
            "copied auth must be owner-only"
        );
        assert_eq!(
            mode(&out.join(BACKUP_MANIFEST_FILE)),
            0o600,
            "manifest must be owner-only"
        );
    }
}
