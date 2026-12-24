//! Append and rotate the profile's audit trail. The fatal drain uses the
//! same lock and file permissions as the live owner.
use serde_json::Value;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::Path;

fn private_append(path: &Path) -> io::Result<File> {
    if path.symlink_metadata().is_ok_and(|m| !m.is_file()) {
        return Err(io::Error::other("Expected a regular audit file"));
    }
    let mut options = OpenOptions::new();
    options.create(true).read(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(io::Error::other("Invalid audit file"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if meta.nlink() != 1 {
            return Err(io::Error::other("Refusing linked audit file"));
        }
        if meta.mode() & 0o077 != 0 {
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
    }
    Ok(file)
}

pub fn append(root: &Path, params: &Value) -> Result<Value, String> {
    let chunk = params["chunk"].as_str().ok_or("missing audit lines")?;
    let limit = params["maxBytes"].as_u64().ok_or("missing audit limit")?;
    let generations = params["maxFiles"]
        .as_u64()
        .filter(|n| (1..=100).contains(n))
        .ok_or("invalid audit retention")?;
    if !valid_chunk(chunk) {
        return Err("invalid audit event".into());
    }
    write_chunk(root, chunk.as_bytes(), limit, generations).map_err(|err| err.to_string())?;
    Ok(Value::Null)
}

/// Append one bounded dispatch batch while validating each event independently.
/// The synchronous fatal drain keeps its chunk contract in `append`.
pub fn append_events(root: &Path, params: &Value) -> Result<Value, String> {
    let events = params["events"].as_array().ok_or("missing audit events")?;
    let limit = params["maxBytes"].as_u64().ok_or("missing audit limit")?;
    let generations = params["maxFiles"]
        .as_u64()
        .filter(|n| (1..=100).contains(n))
        .ok_or("invalid audit retention")?;
    append_batch(root, events, limit, generations).map_err(|err| err.to_string())?;
    Ok(Value::Null)
}

/// `WouldBlock` means another process held the trail and nothing was written.
pub(crate) fn append_batch(
    root: &Path,
    events: &[Value],
    limit: u64,
    generations: u64,
) -> io::Result<()> {
    if events.is_empty() || events.len() > 20_000 {
        return Err(io::Error::other("invalid audit event batch"));
    }
    let mut chunk = Vec::new();
    for event in events {
        if !valid_event(event) {
            return Err(io::Error::other("invalid audit event"));
        }
        serde_json::to_writer(&mut chunk, event)?;
        chunk.push(b'\n');
        if chunk.len() > 12 * 1024 * 1024 {
            return Err(io::Error::other("audit event batch is too large"));
        }
    }
    write_chunk(root, &chunk, limit, generations)
}

fn valid_chunk(chunk: &str) -> bool {
    chunk.ends_with('\n')
        && chunk
            .lines()
            .all(|line| serde_json::from_str::<Value>(line).is_ok_and(|event| valid_event(&event)))
}

fn valid_event(event: &Value) -> bool {
    event["v"] == 1 && event["kind"].is_string() && event["at"].is_string()
}

/// Exclusive use of the audit trail, shared with every process of this root.
pub(crate) struct AuditLock(File);

impl Drop for AuditLock {
    fn drop(&mut self) {
        // Closing the file is not enough: a child forked meanwhile inherits it
        // and would keep the lock until it execs.
        let _ = self.0.unlock();
    }
}

pub(crate) fn lock_audit(root: &Path) -> io::Result<AuditLock> {
    fs::create_dir_all(root)?;
    let guard = private_append(&root.join(".remote-audit.lock"))?;
    // A stalled external writer must not block the host control channel indefinitely.
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(100);
    loop {
        match guard.try_lock() {
            Ok(()) => return Ok(AuditLock(guard)),
            Err(std::fs::TryLockError::WouldBlock) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            Err(err) => return Err(err.into()),
        }
    }
}

fn write_chunk(root: &Path, chunk: &[u8], limit: u64, generations: u64) -> io::Result<()> {
    let _guard = lock_audit(root)?;
    let path = root.join("remote-audit.jsonl");
    let mut file = private_append(&path)?;
    file.write_all(chunk)?;
    if file.metadata()?.len() > limit {
        drop(file);
        let archive = |n| root.join(format!("remote-audit.jsonl.{n}"));
        for n in (1..generations).rev() {
            match fs::rename(archive(n), archive(n + 1)) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                result => result?,
            }
        }
        fs::rename(&path, archive(1))?;
        private_append(&path)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn batch_dispatch_validates_each_event_and_writes_jsonl()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let params = json!({
            "maxBytes": 1024,
            "maxFiles": 2,
            "events": [
                { "v": 1, "at": "2026-09-18T00:00:00.000Z", "kind": "pair", "detail": { "scope": "session:read" } },
                { "v": 1, "at": "2026-09-18T00:00:01.000Z", "kind": "revoke" }
            ]
        });
        append_events(dir.path(), &params)?;
        let content = fs::read_to_string(dir.path().join("remote-audit.jsonl"))?;
        let lines = content.lines().collect::<Vec<_>>();
        assert_eq!(lines.len(), 2);
        assert_eq!(serde_json::from_str::<Value>(lines[0])?["kind"], "pair");
        assert_eq!(serde_json::from_str::<Value>(lines[1])?["kind"], "revoke");
        Ok(())
    }

    #[test]
    fn batch_rejects_invalid_record_without_writing_partial_data() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let params = json!({
            "maxBytes": 1024,
            "maxFiles": 2,
            "events": [
                { "v": 1, "at": "2026-09-18T00:00:00.000Z", "kind": "pair" },
                { "v": 2, "at": "2026-09-18T00:00:01.000Z", "kind": "revoke" }
            ]
        });
        assert!(append_events(dir.path(), &params).is_err());
        assert!(!dir.path().join("remote-audit.jsonl").exists());
        Ok(())
    }

    #[test]
    fn rotates_existing_file_and_limits_history() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        write_chunk(root, b"first", 5, 2)?;
        write_chunk(root, b"!", 5, 2)?;
        write_chunk(root, b"second", 5, 2)?;
        write_chunk(root, b"third!", 5, 2)?;
        assert_eq!(fs::read(root.join("remote-audit.jsonl.2"))?, b"second");
        assert_eq!(fs::read(root.join("remote-audit.jsonl.1"))?, b"third!");
        assert_eq!(fs::metadata(root.join("remote-audit.jsonl"))?.len(), 0);
        assert!(!root.join("remote-audit.jsonl.3").exists());
        Ok(())
    }

    #[test]
    fn a_finished_write_frees_the_lock_for_copies_of_its_handle() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let guard = lock_audit(dir.path())?;
        // A process forked during the write holds such a copy until it execs.
        let _inherited = guard.0.try_clone()?;
        drop(guard);
        write_chunk(dir.path(), b"next", 1024, 2)
    }

    #[cfg(unix)]
    #[test]
    fn refuses_redirected_audit_files() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let other = root.join("unrelated");
        fs::write(&other, b"safe")?;
        std::os::unix::fs::symlink(&other, root.join("remote-audit.jsonl"))?;
        assert!(write_chunk(root, b"!", 5, 2).is_err());
        assert_eq!(fs::read(other)?, b"safe");
        Ok(())
    }
}
