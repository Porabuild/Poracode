use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read};
use std::path::Path;

use serde_json::{Map, Value, json};

use super::{MAX_ENVIRONMENTS, MAX_STORE_BYTES, node_environment_projection};
use crate::import_database::independent_file_identity;
use crate::private_file;

fn validate(records: &Map<String, Value>) -> Result<(), String> {
    let invalid = || "Environment store is invalid or unsupported.".to_owned();
    if records.len() > MAX_ENVIRONMENTS {
        return Err(invalid());
    }
    let mut ids = HashSet::new();
    let mut legacy_ids = HashSet::new();
    for (id, record) in records {
        let projection = node_environment_projection(record).ok_or_else(invalid)?;
        if projection["environmentId"].as_str() != Some(id.as_str())
            || !ids.insert(id.to_ascii_lowercase())
        {
            return Err(invalid());
        }
        for legacy_id in projection["legacyConnectionIds"]
            .as_array()
            .ok_or_else(invalid)?
        {
            if !legacy_ids.insert(legacy_id.as_str().ok_or_else(invalid)?.to_ascii_lowercase()) {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

pub(super) fn read(base_dir: &Path) -> Result<Map<String, Value>, String> {
    let path = base_dir.join("environments.json");
    match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => return Err(error.to_string()),
        Ok(_) => {}
    }
    let identity = independent_file_identity(&path, false)?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000);
    }
    let file = options.open(&path).map_err(|error| error.to_string())?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() > MAX_STORE_BYTES {
        return Err("Environment store is invalid or exceeds the size limit.".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let current = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
        if metadata.nlink() != 1
            || metadata.dev() != current.dev()
            || metadata.ino() != current.ino()
        {
            return Err("Environment store changed while opening.".into());
        }
    }
    #[cfg(windows)]
    if crate::windows_file::from_file(&file).map_err(|error| error.to_string())? != identity {
        return Err("Environment store changed while opening.".into());
    }
    #[cfg(not(windows))]
    let _ = identity;
    let mut raw = Vec::new();
    file.take(MAX_STORE_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|error| error.to_string())?;
    if raw.len() as u64 > MAX_STORE_BYTES {
        return Err("Environment store exceeds the size limit.".into());
    }
    let doc: Value = serde_json::from_slice(&raw).map_err(|_| "Environment store is invalid.")?;
    if doc.as_object().is_none_or(|obj| obj.len() != 2)
        || doc.get("formatVersion").and_then(Value::as_u64) != Some(1)
    {
        return Err("Environment store is invalid or unsupported.".into());
    }
    let entries = doc["environments"]
        .as_array()
        .ok_or("Environment store is invalid.")?;
    if entries.len() > MAX_ENVIRONMENTS {
        return Err("Environment store exceeds the record limit.".into());
    }
    let mut records = Map::new();
    for record in entries {
        let id = record
            .get("environmentId")
            .and_then(Value::as_str)
            .ok_or("Environment store is invalid.")?;
        if records.insert(id.to_owned(), record.clone()).is_some() {
            return Err("Environment store is invalid or unsupported.".into());
        }
    }
    validate(&records)?;
    Ok(records)
}

pub(super) fn write(base_dir: &Path, records: &Map<String, Value>) -> Result<(), String> {
    validate(records)?;
    let path = base_dir.join("environments.json");
    read(base_dir)?;
    // Node serializes records in environment ID order.
    let mut entries: Vec<_> = records.iter().collect();
    entries.sort_by_key(|(id, _)| *id);
    let entries: Vec<_> = entries.into_iter().map(|(_, record)| record).collect();
    let text = serde_json::to_string_pretty(&json!({"formatVersion": 1, "environments": entries}))
        .map_err(|error| error.to_string())?
        + "\n";
    if text.len() as u64 > MAX_STORE_BYTES {
        return Err("Environment store exceeds the size limit.".into());
    }
    private_file::replace(&path, &text)
        .map_err(|_| "Environment store could not be saved.".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(id: &str) -> Value {
        json!({
            "environmentId": id, "revision": 1, "label": "Remote", "target": "user@host",
            "port": 22, "credentialRef": "host-slot", "trust": {"state": "unknown"},
            "runtime": {"hash": "a".repeat(64)}, "legacyConnectionIds": [],
            "desired": "enabled", "createdAt": 1, "updatedAt": 2
        })
    }

    #[test]
    fn round_trip_preserves_full_records_in_node_order() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let first = "12345678-1234-4234-8234-123456789abc";
        let second = "abcdefab-1234-4234-8234-123456789abc";
        let records = Map::from_iter([
            (second.to_owned(), record(second)),
            (first.to_owned(), record(first)),
        ]);
        write(dir.path(), &records)?;
        assert_eq!(read(dir.path())?, records);
        let bytes = fs::read(dir.path().join("environments.json"))?;
        let doc: Value = serde_json::from_slice(&bytes)?;
        assert_eq!(doc["environments"][0]["environmentId"], first);
        assert_eq!(doc["environments"][0]["credentialRef"], "host-slot");
        assert_eq!(doc["environments"][1]["environmentId"], second);
        Ok(())
    }

    #[test]
    fn invalid_records_and_existing_store_are_never_overwritten()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let id = "12345678-1234-4234-8234-123456789abc";
        let path = dir.path().join("environments.json");
        let records = Map::from_iter([(id.to_owned(), record(id))]);
        write(dir.path(), &records)?;
        let original = fs::read(&path)?;
        let mut invalid = records.clone();
        invalid.get_mut(id).ok_or("Missing record")?["credentialRef"] = json!("../secret");
        assert!(write(dir.path(), &invalid).is_err());
        assert_eq!(fs::read(&path)?, original);
        fs::write(&path, b"{\"formatVersion\":2,\"environments\":[]}")?;
        let future = fs::read(&path)?;
        assert!(write(dir.path(), &records).is_err());
        assert_eq!(fs::read(&path)?, future);
        fs::write(&path, vec![b' '; (MAX_STORE_BYTES + 1) as usize])?;
        assert!(read(dir.path()).is_err());
        assert!(write(dir.path(), &records).is_err());
        Ok(())
    }

    #[test]
    fn rejects_linked_store_without_touching_target() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let target = dir.path().join("target.json");
        let path = dir.path().join("environments.json");
        let original = b"{\"formatVersion\":1,\"environments\":[]}";
        fs::write(&target, original)?;
        fs::hard_link(&target, &path)?;
        assert!(read(dir.path()).is_err());
        assert!(write(dir.path(), &Map::new()).is_err());
        assert_eq!(fs::read(target)?, original);
        Ok(())
    }
}
