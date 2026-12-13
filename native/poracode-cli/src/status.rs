//! Host-root owner status for `poracode-cli status`.
//!
//! The owner record (`.host-owner.json`, format v1) is written by
//! `poracode-hostd`; the durable fencing counter lives beside it in
//! `.host-fencing-epoch`. The record is metadata for operators — the SQLite
//! lease, not the JSON file, decides ownership — so a live PID means a live
//! owner, a recorded but dead PID means a stale record, and a missing record
//! means no owner is running.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use poracode_custody::HostRootId;
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::args::StatusOptions;

/// Owner lease metadata beside the owner database.
pub const OWNER_JSON_FILE: &str = ".host-owner.json";
/// Durable fencing-epoch counter kept across owner releases.
pub const FENCING_EPOCH_FILE: &str = ".host-fencing-epoch";
/// `.host-owner.json` format version this CLI understands.
pub const OWNER_JSON_FORMAT_VERSION: u64 = 1;
/// Upper bound for the small owner metadata record.
const MAX_OWNER_RECORD_BYTES: u64 = 64 * 1024;

/// Owner state derived from the lease record and PID liveness.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OwnerState {
    /// The record names a PID that is still running.
    Live,
    /// The record exists but its PID is gone (or the record is unusable).
    Stale,
    /// No owner record exists.
    Stopped,
}

/// One host root's owner status.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerStatus {
    /// Root that was inspected.
    pub root: String,
    /// SHA-256 of the canonical root path, matching `poracode-hostd`.
    pub host_root_id: String,
    /// Derived owner state.
    pub owner: OwnerState,
    /// Recorded owner PID, when the record carries one.
    pub pid: Option<u32>,
    /// Durable fencing epoch, from the owner record or the counter file.
    pub fencing_epoch: Option<u64>,
    /// Owner URL when the record carries one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Why a record was rejected or unreadable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Resolve the default owned host root from the environment.
///
/// `PORACODE_BASE_DIR` names a profile namespace whose owned root is the
/// `.host-v1` sibling; the user-level default mirrors the Node CLI.
pub fn default_host_root() -> PathBuf {
    if let Some(base) = non_empty_env("PORACODE_BASE_DIR") {
        if base.ends_with(".host-v1") {
            return PathBuf::from(base);
        }
        return PathBuf::from(format!("{base}.host-v1"));
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".poracode.host-v1")
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

/// Inspect `root` with the real platform PID probe.
pub fn inspect(root: &Path) -> OwnerStatus {
    inspect_with(root, pid_is_alive)
}

/// Inspect `root` with an injected PID predicate (used by tests).
pub fn inspect_with(root: &Path, is_alive: impl Fn(u32) -> bool) -> OwnerStatus {
    let (epoch, epoch_error) = read_fencing_epoch(root);
    let mut status = OwnerStatus {
        root: root.display().to_string(),
        host_root_id: host_root_id_hex(root),
        owner: OwnerState::Stopped,
        pid: None,
        fencing_epoch: epoch,
        url: None,
        error: epoch_error,
    };

    let record = match fs::read_to_string(root.join(OWNER_JSON_FILE)) {
        Ok(text) if text.len() as u64 <= MAX_OWNER_RECORD_BYTES => text,
        Ok(_) => {
            status.owner = OwnerState::Stale;
            status.error = Some("owner record is too large".to_owned());
            return status;
        }
        Err(error) if error.kind() == ErrorKind::NotFound => return status,
        Err(error) => {
            status.owner = OwnerState::Stale;
            status.error = Some(format!("owner record could not be read: {error}"));
            return status;
        }
    };

    let value: serde_json::Value = match serde_json::from_str(&record) {
        Ok(value) => value,
        Err(error) => {
            status.owner = OwnerState::Stale;
            status.error = Some(format!("owner record is not valid JSON: {error}"));
            return status;
        }
    };

    match value
        .get("formatVersion")
        .and_then(serde_json::Value::as_u64)
    {
        Some(OWNER_JSON_FORMAT_VERSION) => {}
        Some(other) => {
            status.owner = OwnerState::Stale;
            status.error = Some(format!(
                "unsupported owner record formatVersion {other}; expected {OWNER_JSON_FORMAT_VERSION}"
            ));
            return status;
        }
        None => {
            status.owner = OwnerState::Stale;
            status.error = Some("owner record is missing formatVersion".to_owned());
            return status;
        }
    }

    status.pid = value
        .get("pid")
        .and_then(serde_json::Value::as_u64)
        .and_then(|pid| u32::try_from(pid).ok());
    if let Some(epoch) = value
        .get("fencingEpoch")
        .and_then(serde_json::Value::as_u64)
    {
        status.fencing_epoch = Some(epoch);
        status.error = None;
    }
    status.url = value
        .get("url")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
        .filter(|url| !url.is_empty());

    let Some(pid) = status.pid else {
        status.owner = OwnerState::Stale;
        status.error = Some("owner record has no valid pid".to_owned());
        return status;
    };
    status.owner = if pid != 0 && is_alive(pid) {
        OwnerState::Live
    } else {
        OwnerState::Stale
    };
    status
}

fn read_fencing_epoch(root: &Path) -> (Option<u64>, Option<String>) {
    let path = root.join(FENCING_EPOCH_FILE);
    match fs::read_to_string(&path) {
        Ok(text) => match text.trim().parse::<u64>() {
            Ok(epoch) => (Some(epoch), None),
            Err(_) => (
                None,
                Some(format!(
                    "fencing epoch counter {} is not a number",
                    path.display()
                )),
            ),
        },
        Err(error) if error.kind() == ErrorKind::NotFound => (None, None),
        Err(error) => (
            None,
            Some(format!(
                "fencing epoch counter {} could not be read: {error}",
                path.display()
            )),
        ),
    }
}

/// Lowercase hex host-root identity, matching `poracode-hostd`.
pub fn host_root_id_hex(root: &Path) -> String {
    let identity = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    hex_host_root_id(host_root_id(identity.as_os_str().as_encoded_bytes()))
}

fn host_root_id(identity: &[u8]) -> HostRootId {
    let digest = Sha256::digest(identity);
    let mut bytes = [0u8; 32];
    bytes.copy_from_slice(&digest);
    HostRootId(bytes)
}

fn hex_host_root_id(id: HostRootId) -> String {
    let mut hex = String::with_capacity(64);
    for &byte in id.0.iter() {
        use std::fmt::Write;
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// True when `pid` is a running process.
#[cfg(unix)]
pub fn pid_is_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    // SAFETY: signal 0 performs only the standard kill permission/existence
    // check; no handler runs and no process is signalled.
    let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if result == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// True when `pid` is a running process.
#[cfg(windows)]
pub fn pid_is_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let filter = format!("PID eq {pid}");
    let output = std::process::Command::new("tasklist")
        .args(["/FI", &filter, "/FO", "CSV", "/NH"])
        .output();
    match output {
        Ok(output) if output.status.success() => {
            String::from_utf8_lossy(&output.stdout).contains(&format!("\"{pid}\""))
        }
        _ => false,
    }
}

/// Non-Unix, non-Windows hosts cannot verify a PID.
#[cfg(not(any(unix, windows)))]
pub fn pid_is_alive(_pid: u32) -> bool {
    false
}

/// Human-readable `status` output.
pub fn render_text(status: &OwnerStatus) -> String {
    let mut lines = vec![
        format!("root: {}", status.root),
        format!("hostRootId: {}", status.host_root_id),
        format!("owner: {}", state_name(status.owner)),
        format!(
            "pid: {}",
            status
                .pid
                .map_or_else(|| "none".to_owned(), |pid| pid.to_string())
        ),
        format!(
            "fencingEpoch: {}",
            status
                .fencing_epoch
                .map_or_else(|| "none".to_owned(), |epoch| epoch.to_string())
        ),
    ];
    if let Some(url) = &status.url {
        lines.push(format!("url: {url}"));
    }
    if let Some(error) = &status.error {
        lines.push(format!("error: {error}"));
    }
    let mut text = lines.join("\n");
    text.push('\n');
    text
}

fn state_name(state: OwnerState) -> &'static str {
    match state {
        OwnerState::Live => "live",
        OwnerState::Stale => "stale",
        OwnerState::Stopped => "stopped",
    }
}

/// Run `status` and print its report.
pub fn run(options: &StatusOptions) -> i32 {
    let root = options.root.clone().unwrap_or_else(default_host_root);
    let status = inspect(&root);
    if options.json {
        match serde_json::to_string_pretty(&status) {
            Ok(text) => println!("{text}"),
            Err(error) => {
                eprintln!("poracode-cli: could not serialize status: {error}");
                return 1;
            }
        }
        return 0;
    }
    print!("{}", render_text(&status));
    0
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    fn write(path: &Path, text: &str) {
        std::fs::write(path, text).expect("write fixture");
    }

    #[test]
    fn host_root_id_is_sha256_of_the_identity_bytes() {
        let id = host_root_id(b"abc");
        assert_eq!(
            hex_host_root_id(id),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let root = std::path::Path::new("some-root");
        assert_eq!(host_root_id_hex(root).len(), 64);
        assert_eq!(host_root_id_hex(root), host_root_id_hex(root));
    }

    #[test]
    fn missing_owner_record_reports_stopped_with_epoch() {
        let dir = tempfile::tempdir().expect("tempdir");
        write(&dir.path().join(FENCING_EPOCH_FILE), "4\n");
        let status = inspect_with(dir.path(), |_| true);
        assert_eq!(status.owner, OwnerState::Stopped);
        assert_eq!(status.pid, None);
        assert_eq!(status.fencing_epoch, Some(4));
        assert_eq!(status.error, None);
        assert!(render_text(&status).contains("owner: stopped"));
    }

    #[test]
    fn live_owner_record_reports_live() {
        let dir = tempfile::tempdir().expect("tempdir");
        write(
            &dir.path().join(OWNER_JSON_FILE),
            r#"{"formatVersion":1,"ownerGeneration":"generation","fencingEpoch":7,"pid":42,"startedAtMs":1000,"url":"http://127.0.0.1:1234/"}"#,
        );
        let status = inspect_with(dir.path(), |pid| pid == 42);
        assert_eq!(status.owner, OwnerState::Live);
        assert_eq!(status.pid, Some(42));
        assert_eq!(status.fencing_epoch, Some(7));
        assert_eq!(status.url.as_deref(), Some("http://127.0.0.1:1234/"));
        assert_eq!(status.error, None);
    }

    #[test]
    fn dead_owner_pid_reports_stale() {
        let dir = tempfile::tempdir().expect("tempdir");
        write(
            &dir.path().join(OWNER_JSON_FILE),
            r#"{"formatVersion":1,"fencingEpoch":2,"pid":99,"startedAtMs":1000}"#,
        );
        let status = inspect_with(dir.path(), |_| false);
        assert_eq!(status.owner, OwnerState::Stale);
        assert_eq!(status.pid, Some(99));
        assert_eq!(status.error, None);
    }

    #[test]
    fn malformed_and_unknown_records_fail_closed() {
        let dir = tempfile::tempdir().expect("tempdir");
        write(&dir.path().join(OWNER_JSON_FILE), "not json");
        let status = inspect_with(dir.path(), |_| true);
        assert_eq!(status.owner, OwnerState::Stale);
        assert!(
            status
                .error
                .as_deref()
                .is_some_and(|error| error.contains("not valid JSON"))
        );

        write(
            &dir.path().join(OWNER_JSON_FILE),
            r#"{"formatVersion":2,"pid":1}"#,
        );
        let status = inspect_with(dir.path(), |_| true);
        assert_eq!(status.owner, OwnerState::Stale);
        assert!(
            status
                .error
                .as_deref()
                .is_some_and(|error| error.contains("formatVersion"))
        );

        write(&dir.path().join(OWNER_JSON_FILE), r#"{"formatVersion":1}"#);
        let status = inspect_with(dir.path(), |_| true);
        assert_eq!(status.owner, OwnerState::Stale);
        assert!(
            status
                .error
                .as_deref()
                .is_some_and(|error| error.contains("pid"))
        );
    }

    #[test]
    fn invalid_epoch_counter_is_reported() {
        let dir = tempfile::tempdir().expect("tempdir");
        write(&dir.path().join(FENCING_EPOCH_FILE), "not-a-number\n");
        let status = inspect_with(dir.path(), |_| true);
        assert_eq!(status.owner, OwnerState::Stopped);
        assert_eq!(status.fencing_epoch, None);
        assert!(
            status
                .error
                .as_deref()
                .is_some_and(|error| error.contains("not a number"))
        );
    }
}
