//! Safe persistence for disposable remote image-preview decorations.

use base64::{Engine as _, engine::general_purpose::STANDARD};
use poracode_hostdb_writer::stdio::HostReply;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

const STORE_NAME: &str = "image-previews-v1";
const MAX_ENTRIES: usize = 4096;
const MAX_SCAN_ENTRIES: usize = MAX_ENTRIES * 2;
const MAX_STORED_BYTES: u64 = 32 * 1024 * 1024;
// Mirrors the TS in-memory cache. The host's framed reply limit is 16 MiB;
// an 8 MiB encoded preload ceiling leaves room for its RPC envelope.
const MAX_PRELOAD_ENTRIES: usize = 512;
const MAX_PRELOAD_BYTES: usize = 1024 * 1024;
const MAX_PRELOAD_REPLY_BYTES: usize = 8 * 1024 * 1024;
const MAX_FIELD_BYTES: usize = 4 * 1024;
const MAX_FILE_BYTES: u64 = 32 * 1024;
const VARIANT_STORE_NAME: &str = "image-card-variants-v1";
const MAX_VARIANT_FILES: usize = 512;
const MAX_VARIANT_SCAN_FILES: usize = MAX_VARIANT_FILES * 2;
const MAX_VARIANT_BYTES: u64 = 128 * 1024 * 1024;
const MAX_VARIANT_CHUNK_BYTES: usize = 2 * 1024 * 1024;
const MAX_VARIANT_WRITES: usize = 8;
const MAX_VARIANT_MIME_BYTES: usize = 64;

#[derive(Default)]
pub struct ImageStore {
    state: Arc<Mutex<StoreState>>,
}

#[derive(Default)]
struct StoreState {
    variant_writes: HashMap<String, VariantWrite>,
}

struct VariantWrite {
    dir: PathBuf,
    path: PathBuf,
    key: String,
    expected_bytes: u64,
    received_bytes: u64,
}

#[derive(Clone)]
struct StoredFile {
    name: String,
    path: PathBuf,
    size: u64,
    modified: SystemTime,
}

impl ImageStore {
    pub fn dispatch(&mut self, root: &Path, op: &str, params: &Value) -> Result<HostReply, String> {
        let store_name = match op {
            "host.imagePreview.list" | "host.imagePreview.write" => STORE_NAME,
            "host.imageVariant.list"
            | "host.imageVariant.readChunk"
            | "host.imageVariant.writeBegin"
            | "host.imageVariant.writeChunk"
            | "host.imageVariant.writeCommit"
            | "host.imageVariant.writeCancel"
            | "host.imageVariant.remove" => VARIANT_STORE_NAME,
            _ => return Err(format!("unsupported image store operation: {op}")),
        };
        let dir = params
            .get("dir")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty() && value.len() <= 4096)
            .map(PathBuf::from)
            .ok_or_else(|| "invalid image store request".to_owned())?;
        let expected = root.join("cache").join(store_name);
        if !dir.is_absolute() || dir != expected {
            return Err("invalid image store path".into());
        }
        let root = root.to_path_buf();
        let state = Arc::clone(&self.state);
        match op {
            "host.imagePreview.list" => Ok(HostReply::Read(Box::new(move || {
                let _guard = state
                    .lock()
                    .map_err(|_| "image preview store unavailable".to_owned())?;
                let dir = ensure_store_dir(&root, &dir, STORE_NAME)?;
                let entries = list_entries(&dir)?;
                let response = json!({ "entries": entries });
                let response_bytes = serde_json::to_vec(&response)
                    .map_err(|_| "image preview store read failed".to_owned())?;
                if response_bytes.len() > MAX_PRELOAD_REPLY_BYTES {
                    return Err("image preview preload exceeds response limit".into());
                }
                Ok(response)
            }))),
            "host.imagePreview.write" => {
                let key = params
                    .get("key")
                    .and_then(Value::as_str)
                    .filter(|value| valid_field(value))
                    .map(str::to_owned)
                    .ok_or_else(|| "invalid image preview entry".to_owned())?;
                let preview = params
                    .get("preview")
                    .and_then(Value::as_str)
                    .filter(|value| valid_preview(value))
                    .map(str::to_owned)
                    .ok_or_else(|| "invalid image preview entry".to_owned())?;
                Ok(HostReply::Read(Box::new(move || {
                    let _guard = state
                        .lock()
                        .map_err(|_| "image preview store unavailable".to_owned())?;
                    let dir = ensure_store_dir(&root, &dir, STORE_NAME)?;
                    write_entry(&dir, &key, &preview)?;
                    prune_store(&dir)?;
                    Ok(json!({ "ok": true }))
                })))
            }
            "host.imageVariant.list" => Ok(HostReply::Read(Box::new(move || {
                let _guard = state
                    .lock()
                    .map_err(|_| "image variant store unavailable".to_owned())?;
                let dir = ensure_store_dir(&root, &dir, VARIANT_STORE_NAME)?;
                cleanup_orphan_variant_temps(&dir, &_guard)?;
                let entries = list_variants(&dir)?;
                Ok(json!({ "entries": entries }))
            }))),
            "host.imageVariant.readChunk" => {
                let key = required_variant_key(params)?;
                let offset = params
                    .get("offset")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| "invalid image variant offset".to_owned())?;
                Ok(HostReply::Read(Box::new(move || {
                    let _guard = state
                        .lock()
                        .map_err(|_| "image variant store unavailable".to_owned())?;
                    let dir = ensure_store_dir(&root, &dir, VARIANT_STORE_NAME)?;
                    read_variant_chunk(&dir, &key, offset)
                })))
            }
            "host.imageVariant.writeBegin" => {
                let key = required_variant_key(params)?;
                let expected_bytes = params
                    .get("totalBytes")
                    .and_then(Value::as_u64)
                    .filter(|bytes| (7..=MAX_VARIANT_BYTES).contains(bytes))
                    .ok_or_else(|| "invalid image variant length".to_owned())?;
                Ok(HostReply::Read(Box::new(move || {
                    let mut state = state
                        .lock()
                        .map_err(|_| "image variant store unavailable".to_owned())?;
                    let dir = ensure_store_dir(&root, &dir, VARIANT_STORE_NAME)?;
                    begin_variant_write(&mut state, &dir, &key, expected_bytes)
                })))
            }
            "host.imageVariant.writeChunk" => {
                let write_id = required_write_id(params)?;
                let offset = params
                    .get("offset")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| "invalid image variant offset".to_owned())?;
                let data = params
                    .get("dataBase64")
                    .and_then(Value::as_str)
                    .filter(|value| value.len() <= MAX_VARIANT_CHUNK_BYTES.div_ceil(3) * 4)
                    .map(str::to_owned)
                    .ok_or_else(|| "invalid image variant chunk".to_owned())?;
                Ok(HostReply::Read(Box::new(move || {
                    let mut state = state
                        .lock()
                        .map_err(|_| "image variant store unavailable".to_owned())?;
                    let dir = ensure_store_dir(&root, &dir, VARIANT_STORE_NAME)?;
                    append_variant_write(&mut state, &dir, &write_id, offset, &data)
                })))
            }
            "host.imageVariant.writeCommit" => {
                let write_id = required_write_id(params)?;
                Ok(HostReply::Read(Box::new(move || {
                    let mut state = state
                        .lock()
                        .map_err(|_| "image variant store unavailable".to_owned())?;
                    let dir = ensure_store_dir(&root, &dir, VARIANT_STORE_NAME)?;
                    commit_variant_write(&mut state, &dir, &write_id)
                })))
            }
            "host.imageVariant.writeCancel" => {
                let write_id = required_write_id(params)?;
                Ok(HostReply::Read(Box::new(move || {
                    let mut state = state
                        .lock()
                        .map_err(|_| "image variant store unavailable".to_owned())?;
                    let dir = ensure_store_dir(&root, &dir, VARIANT_STORE_NAME)?;
                    cancel_variant_write(&mut state, &dir, &write_id)
                })))
            }
            "host.imageVariant.remove" => {
                let key = required_variant_key(params)?;
                Ok(HostReply::Read(Box::new(move || {
                    let _guard = state
                        .lock()
                        .map_err(|_| "image variant store unavailable".to_owned())?;
                    let dir = ensure_store_dir(&root, &dir, VARIANT_STORE_NAME)?;
                    remove_variant(&dir, &key)
                })))
            }
            _ => Err(format!("unsupported image store operation: {op}")),
        }
    }
}

fn valid_field(value: &str) -> bool {
    !value.is_empty() && value.len() <= MAX_FIELD_BYTES
}

fn valid_preview(value: &str) -> bool {
    valid_field(value) && value.to_ascii_lowercase().starts_with("data:image/")
}

fn ensure_store_dir(root: &Path, requested: &Path, store_name: &str) -> Result<PathBuf, String> {
    let root_real = fs::canonicalize(root).map_err(|_| "image preview store unavailable")?;
    let expected = root.join("cache").join(store_name);
    if requested != expected {
        return Err("invalid image preview store path".into());
    }
    ensure_directory(&root_real.join("cache"), &root_real)?;
    let store = root_real.join("cache").join(store_name);
    ensure_directory(&store, &root_real)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&store, fs::Permissions::from_mode(0o700))
            .map_err(|_| "image preview store unavailable")?;
    }
    Ok(store)
}

fn ensure_directory(path: &Path, root: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err("image preview store path is unsafe".into());
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            fs::create_dir(path).map_err(|_| "image preview store unavailable")?;
        }
        Err(_) => return Err("image preview store unavailable".into()),
    }
    let metadata = fs::symlink_metadata(path).map_err(|_| "image preview store unavailable")?;
    let canonical = fs::canonicalize(path).map_err(|_| "image preview store unavailable")?;
    if metadata.file_type().is_symlink()
        || !metadata.is_dir()
        || canonical != path
        || !canonical.starts_with(root)
    {
        return Err("image preview store path is unsafe".into());
    }
    Ok(())
}

fn list_entries(dir: &Path) -> Result<Vec<Value>, String> {
    let mut files = collect_files(dir)?;
    files.sort_by(|left, right| {
        right
            .modified
            .cmp(&left.modified)
            .then_with(|| left.name.cmp(&right.name))
    });
    let mut kept = Vec::new();
    let mut bytes = 0u64;
    for file in files {
        if kept.len() < MAX_ENTRIES && bytes.saturating_add(file.size) <= MAX_STORED_BYTES {
            bytes += file.size;
            kept.push(file);
        } else {
            safe_remove_file(dir, &file.path)?;
        }
    }
    let mut entries = Vec::with_capacity(MAX_PRELOAD_ENTRIES);
    let mut logical_bytes = 0usize;
    for file in kept {
        let Some(entry) = read_entry(dir, &file)? else {
            continue;
        };
        let key_bytes = entry["key"].as_str().map_or(0, str::len);
        let preview_bytes = entry["preview"].as_str().map_or(0, str::len);
        let entry_bytes = key_bytes.saturating_add(preview_bytes);
        if entries.len() >= MAX_PRELOAD_ENTRIES
            || logical_bytes.saturating_add(entry_bytes) > MAX_PRELOAD_BYTES
        {
            break;
        }
        logical_bytes += entry_bytes;
        entries.push(entry);
    }
    entries.reverse();
    Ok(entries)
}

fn prune_store(dir: &Path) -> Result<(), String> {
    let mut files = collect_files(dir)?;
    files.sort_by(|left, right| {
        right
            .modified
            .cmp(&left.modified)
            .then_with(|| left.name.cmp(&right.name))
    });
    let mut kept_count = 0usize;
    let mut kept_bytes = 0u64;
    for file in files {
        if kept_count < MAX_ENTRIES && kept_bytes.saturating_add(file.size) <= MAX_STORED_BYTES {
            kept_count += 1;
            kept_bytes += file.size;
        } else {
            safe_remove_file(dir, &file.path)?;
        }
    }
    Ok(())
}

fn collect_files(dir: &Path) -> Result<Vec<StoredFile>, String> {
    ensure_contained_dir(dir)?;
    let entries = fs::read_dir(dir).map_err(|_| "image preview store unavailable")?;
    let mut files = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| "image preview store unavailable")?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !valid_store_name(&name) {
            continue;
        }
        let path = entry.path();
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            continue;
        }
        if files.len() >= MAX_SCAN_ENTRIES {
            return Err("image preview store exceeds scan limit".into());
        }
        let modified = metadata.modified().unwrap_or(UNIX_EPOCH);
        files.push(StoredFile {
            name,
            path,
            size: metadata.len(),
            modified,
        });
    }
    Ok(files)
}

fn valid_store_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() == 69
        && bytes[64..] == *b".json"
        && bytes[..64]
            .iter()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte))
}

fn read_entry(dir: &Path, file: &StoredFile) -> Result<Option<Value>, String> {
    let opened = match open_regular_file(dir, &file.path, false) {
        Ok(file) => file,
        Err(_) => return Ok(None),
    };
    let mut bytes = Vec::with_capacity(file.size as usize);
    opened
        .take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "image preview store read failed")?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Ok(None);
    }
    let parsed: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) => return Ok(None),
    };
    let Some(key) = parsed.get("key").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(preview) = parsed.get("preview").and_then(Value::as_str) else {
        return Ok(None);
    };
    if !valid_field(key) || !valid_preview(preview) || store_file_name(key) != file.name {
        return Ok(None);
    }
    Ok(Some(json!({ "key": key, "preview": preview })))
}

fn write_entry(dir: &Path, key: &str, preview: &str) -> Result<(), String> {
    if !valid_field(key) || !valid_preview(preview) {
        return Err("invalid image preview entry".into());
    }
    ensure_contained_dir(dir)?;
    let name = store_file_name(key);
    let destination = dir.join(&name);
    match fs::symlink_metadata(&destination) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            return Err("image preview store path is unsafe".into());
        }
        Err(error) if error.kind() != io::ErrorKind::NotFound => {
            return Err("image preview store unavailable".into());
        }
        _ => {}
    }
    let body = serde_json::to_vec(&json!({ "key": key, "preview": preview }))
        .map_err(|_| "invalid image preview entry")?;
    if body.len() as u64 > MAX_FILE_BYTES {
        return Err("invalid image preview entry".into());
    }
    atomic_replace(dir, &destination, &body)?;
    ensure_contained_dir(dir)?;
    Ok(())
}

fn atomic_replace(dir: &Path, destination: &Path, body: &[u8]) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut temporary = crate::windows_file::create_owner_only_temp(dir)
            .map_err(|_| "image preview store write failed")?;
        ensure_contained_dir(dir)?;
        temporary
            .file_mut()
            .write_all(body)
            .and_then(|()| temporary.file_mut().sync_all())
            .map_err(|_| "image preview store write failed")?;
        if fs::symlink_metadata(destination).is_ok() {
            let _existing = open_regular_file(dir, destination, false)?;
        }
        temporary
            .replace(destination)
            .map_err(|_| "image preview store write failed")?;
        return Ok(());
    }
    #[cfg(not(windows))]
    {
        let temporary = dir.join(format!(".{}.tmp", uuid::Uuid::new_v4().simple()));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
        }
        let mut file = options
            .open(&temporary)
            .map_err(|_| "image preview store write failed")?;
        if ensure_contained_dir(dir).is_err()
            || fs::canonicalize(&temporary)
                .ok()
                .is_none_or(|path| path.parent() != Some(dir))
        {
            drop(file);
            let _ = fs::remove_file(&temporary);
            return Err("image preview store path is unsafe".into());
        }
        let result = file
            .write_all(body)
            .and_then(|()| file.sync_all())
            .map_err(|_| "image preview store write failed".to_owned());
        if let Err(error) = result {
            let _ = fs::remove_file(&temporary);
            return Err(error);
        }
        if fs::symlink_metadata(destination).is_ok() {
            let _existing = open_regular_file(dir, destination, false)?;
        }
        if fs::rename(&temporary, destination).is_err() {
            let _ = fs::remove_file(&temporary);
            return Err("image preview store write failed".into());
        }
        Ok(())
    }
}

fn open_regular_file(dir: &Path, path: &Path, write: bool) -> Result<File, String> {
    open_regular_file_with_limit(dir, path, write, MAX_FILE_BYTES)
}

fn open_regular_file_with_limit(
    dir: &Path,
    path: &Path,
    write: bool,
    max_bytes: u64,
) -> Result<File, String> {
    ensure_contained_dir(dir)?;
    if path.parent() != Some(dir) {
        return Err("image preview store path is unsafe".into());
    }
    let before = fs::symlink_metadata(path).map_err(|_| "image preview store read failed")?;
    if before.file_type().is_symlink() || !before.is_file() || before.len() > max_bytes {
        return Err("image preview store path is unsafe".into());
    }
    let mut options = OpenOptions::new();
    options.read(true).write(write);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options
        .open(path)
        .map_err(|_| "image preview store read failed")?;
    let opened = file
        .metadata()
        .map_err(|_| "image preview store read failed")?;
    let after = fs::symlink_metadata(path).map_err(|_| "image preview store read failed")?;
    if !opened.is_file()
        || after.file_type().is_symlink()
        || !after.is_file()
        || opened.len() > max_bytes
    {
        return Err("image preview store path is unsafe".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened.dev() != after.dev() || opened.ino() != after.ino() || opened.nlink() != 1 {
            return Err("image preview store path is unsafe".into());
        }
    }
    #[cfg(windows)]
    {
        let opened_identity = crate::windows_file::from_file(&file)
            .map_err(|_| "image preview store path is unsafe")?;
        let path_identity =
            crate::windows_file::at_path(path).map_err(|_| "image preview store path is unsafe")?;
        if opened_identity != path_identity {
            return Err("image preview store path is unsafe".into());
        }
    }
    ensure_contained_dir(dir)?;
    Ok(file)
}

fn safe_remove_file(dir: &Path, path: &Path) -> Result<(), String> {
    ensure_contained_dir(dir)?;
    if path.parent() != Some(dir) {
        return Err("image preview store path is unsafe".into());
    }
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("image preview store unavailable".into()),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Ok(());
    }
    // Unlink the directory entry only; remove_file never follows a symlink,
    // and eviction must not read or modify a target reached through one.
    ensure_contained_dir(dir)?;
    let current = fs::symlink_metadata(path).map_err(|_| "image preview store unavailable")?;
    if current.file_type().is_symlink() || !current.is_file() {
        return Ok(());
    }
    fs::remove_file(path).map_err(|_| "image preview store write failed".to_owned())
}

fn ensure_contained_dir(dir: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(dir).map_err(|_| "image preview store unavailable")?;
    let canonical = fs::canonicalize(dir).map_err(|_| "image preview store unavailable")?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() || canonical != dir {
        return Err("image preview store path is unsafe".into());
    }
    Ok(())
}

fn store_file_name(key: &str) -> String {
    let digest = Sha256::digest(key.as_bytes());
    let mut name = String::with_capacity(69);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(name, "{byte:02x}");
    }
    name.push_str(".json");
    name
}

fn required_variant_key(params: &Value) -> Result<String, String> {
    params
        .get("key")
        .and_then(Value::as_str)
        .filter(|key| valid_field(key))
        .map(str::to_owned)
        .ok_or_else(|| "invalid image variant key".to_owned())
}

fn required_write_id(params: &Value) -> Result<String, String> {
    params
        .get("writeId")
        .and_then(Value::as_str)
        .filter(|value| {
            value.len() == 32
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
        .map(str::to_owned)
        .ok_or_else(|| "invalid image variant write id".to_owned())
}

fn variant_file_name(key: &str) -> String {
    format!("{}.bin", sha256_hex(key.as_bytes()))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut value = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(value, "{byte:02x}");
    }
    value
}

fn valid_variant_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() == 68
        && bytes[64..] == *b".bin"
        && bytes[..64]
            .iter()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte))
}

#[derive(Clone)]
struct StoredVariant {
    name: String,
    path: PathBuf,
    size: u64,
    modified_ms: u64,
}

fn collect_variants(dir: &Path) -> Result<Vec<StoredVariant>, String> {
    ensure_contained_dir(dir)?;
    let entries = fs::read_dir(dir).map_err(|_| "image variant store unavailable")?;
    let mut files = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| "image variant store unavailable")?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !valid_variant_name(&name) {
            continue;
        }
        let path = entry.path();
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            continue;
        }
        if files.len() >= MAX_VARIANT_SCAN_FILES {
            return Err("image variant store exceeds scan limit".into());
        }
        let modified_ms = metadata
            .modified()
            .unwrap_or(UNIX_EPOCH)
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .min(u128::from(u64::MAX)) as u64;
        files.push(StoredVariant {
            name,
            path,
            size: metadata.len(),
            modified_ms,
        });
    }
    Ok(files)
}

fn list_variants(dir: &Path) -> Result<Vec<Value>, String> {
    let mut files = collect_variants(dir)?;
    files.sort_by(|left, right| {
        right
            .modified_ms
            .cmp(&left.modified_ms)
            .then_with(|| left.name.cmp(&right.name))
    });
    let mut kept = Vec::new();
    let mut bytes = 0u64;
    for file in files {
        if kept.len() < MAX_VARIANT_FILES && bytes.saturating_add(file.size) <= MAX_VARIANT_BYTES {
            bytes += file.size;
            kept.push(file);
        } else {
            safe_remove_file(dir, &file.path)?;
        }
    }
    kept.reverse();
    Ok(kept
        .into_iter()
        .map(|entry| {
            json!({
                "name": entry.name,
                "size": entry.size,
                "modifiedMs": entry.modified_ms,
            })
        })
        .collect())
}

fn prune_variants(dir: &Path) -> Result<(), String> {
    let mut files = collect_variants(dir)?;
    files.sort_by(|left, right| {
        right
            .modified_ms
            .cmp(&left.modified_ms)
            .then_with(|| left.name.cmp(&right.name))
    });
    let mut count = 0usize;
    let mut bytes = 0u64;
    for file in files {
        if count < MAX_VARIANT_FILES && bytes.saturating_add(file.size) <= MAX_VARIANT_BYTES {
            count += 1;
            bytes += file.size;
        } else {
            safe_remove_file(dir, &file.path)?;
        }
    }
    Ok(())
}

fn cleanup_orphan_variant_temps(dir: &Path, state: &StoreState) -> Result<(), String> {
    ensure_contained_dir(dir)?;
    let active = state
        .variant_writes
        .values()
        .map(|write| write.path.clone())
        .collect::<std::collections::HashSet<_>>();
    for entry in fs::read_dir(dir).map_err(|_| "image variant store unavailable")? {
        let entry = entry.map_err(|_| "image variant store unavailable")?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_variant_temp_name(&name) || active.contains(&path) {
            continue;
        }
        safe_remove_file(dir, &path)?;
    }
    Ok(())
}

fn is_variant_temp_name(name: &str) -> bool {
    let Some(id) = name.strip_prefix(".variant-write-") else {
        return false;
    };
    let Some(id) = id.strip_suffix(".tmp") else {
        return false;
    };
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn begin_variant_write(
    state: &mut StoreState,
    dir: &Path,
    key: &str,
    expected_bytes: u64,
) -> Result<Value, String> {
    if state.variant_writes.len() >= MAX_VARIANT_WRITES {
        return Err("too many image variant writes".into());
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    let path = dir.join(format!(".variant-write-{id}.tmp"));
    create_variant_temp(&path)?;
    state.variant_writes.insert(
        id.clone(),
        VariantWrite {
            dir: dir.to_path_buf(),
            path,
            key: key.to_owned(),
            expected_bytes,
            received_bytes: 0,
        },
    );
    Ok(json!({ "writeId": id, "chunkBytes": MAX_VARIANT_CHUNK_BYTES }))
}

fn create_variant_temp(path: &Path) -> Result<(), String> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options
        .open(path)
        .map_err(|_| "image variant store write failed")?;
    if !file
        .metadata()
        .map_err(|_| "image variant store write failed")?
        .is_file()
    {
        drop(file);
        let _ = fs::remove_file(path);
        return Err("image variant store path is unsafe".into());
    }
    Ok(())
}

fn append_variant_write(
    state: &mut StoreState,
    dir: &Path,
    write_id: &str,
    offset: u64,
    data_base64: &str,
) -> Result<Value, String> {
    let data = STANDARD
        .decode(data_base64)
        .map_err(|_| "invalid image variant chunk".to_owned())?;
    if data.is_empty()
        || data.len() > MAX_VARIANT_CHUNK_BYTES
        || STANDARD.encode(&data) != data_base64
    {
        return Err("invalid image variant chunk".into());
    }
    let Some(write) = state.variant_writes.get_mut(write_id) else {
        return Err("unknown image variant write".into());
    };
    if write.dir != dir
        || offset != write.received_bytes
        || write
            .received_bytes
            .checked_add(data.len() as u64)
            .is_none_or(|end| end > write.expected_bytes)
    {
        return Err("invalid image variant write offset".into());
    }
    let mut file = open_regular_file_with_limit(dir, &write.path, true, MAX_VARIANT_BYTES)?;
    if file
        .metadata()
        .map_err(|_| "image variant store write failed")?
        .len()
        != offset
    {
        return Err("image variant write length changed".into());
    }
    file.seek(SeekFrom::Start(offset))
        .map_err(|_| "image variant store write failed")?;
    if let Err(error) = file.write_all(&data) {
        let _ = file.set_len(offset);
        return Err(format!("image variant store write failed: {error}"));
    }
    write.received_bytes += data.len() as u64;
    Ok(json!({ "received": write.received_bytes }))
}

fn commit_variant_write(
    state: &mut StoreState,
    dir: &Path,
    write_id: &str,
) -> Result<Value, String> {
    let Some(write) = state.variant_writes.get(write_id) else {
        return Err("unknown image variant write".into());
    };
    if write.dir != dir || write.received_bytes != write.expected_bytes {
        return Err("incomplete image variant write".into());
    }
    let path = write.path.clone();
    let key = write.key.clone();
    let mut file = open_regular_file_with_limit(dir, &path, true, MAX_VARIANT_BYTES)?;
    if !validate_variant_envelope(&mut file, write.expected_bytes)? {
        let _ = file.set_len(0);
        drop(file);
        let _ = safe_remove_file(dir, &path);
        state.variant_writes.remove(write_id);
        return Err("invalid image variant envelope".into());
    }
    file.sync_all()
        .map_err(|_| "image variant store write failed")?;
    drop(file);
    let destination = dir.join(variant_file_name(&key));
    match fs::symlink_metadata(&destination) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            return Err("image variant store path is unsafe".into());
        }
        Err(error) if error.kind() != io::ErrorKind::NotFound => {
            return Err("image variant store write failed".into());
        }
        _ => {}
    }
    fs::rename(&path, &destination).map_err(|_| "image variant store write failed")?;
    state.variant_writes.remove(write_id);
    prune_variants(dir)?;
    Ok(json!({ "ok": true }))
}

fn validate_variant_envelope(file: &mut File, expected_bytes: u64) -> Result<bool, String> {
    if expected_bytes < 7
        || file
            .metadata()
            .map_err(|_| "image variant store read failed")?
            .len()
            != expected_bytes
    {
        return Ok(false);
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|_| "image variant store read failed")?;
    let mut header = [0u8; 5];
    if file.read_exact(&mut header).is_err() || &header[..4] != b"PCV1" {
        return Ok(false);
    }
    let mime_len = usize::from(header[4]);
    if mime_len == 0 || mime_len > MAX_VARIANT_MIME_BYTES || expected_bytes <= (5 + mime_len) as u64
    {
        return Ok(false);
    }
    let mut mime = vec![0u8; mime_len];
    if file.read_exact(&mut mime).is_err() {
        return Ok(false);
    }
    Ok(valid_variant_mime(&mime))
}

fn valid_variant_mime(mime: &[u8]) -> bool {
    mime.len() >= 7
        && mime[..6].eq_ignore_ascii_case(b"image/")
        && mime[6..]
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'.' | b'+' | b'-'))
}

fn read_variant_chunk(dir: &Path, key: &str, offset: u64) -> Result<Value, String> {
    let path = dir.join(variant_file_name(key));
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(_) => return Ok(Value::Null),
    };
    if metadata.file_type().is_symlink()
        || !metadata.is_file()
        || metadata.len() > MAX_VARIANT_BYTES
    {
        let _ = safe_remove_file(dir, &path);
        return Ok(Value::Null);
    }
    let mut file = match open_regular_file_with_limit(dir, &path, false, MAX_VARIANT_BYTES) {
        Ok(file) => file,
        Err(_) => {
            let _ = safe_remove_file(dir, &path);
            return Ok(Value::Null);
        }
    };
    let total_bytes = file
        .metadata()
        .map_err(|_| "image variant store read failed")?
        .len();
    if !validate_variant_envelope(&mut file, total_bytes)? {
        drop(file);
        let _ = safe_remove_file(dir, &path);
        return Ok(Value::Null);
    }
    let chunk_len = total_bytes
        .saturating_sub(offset)
        .min(MAX_VARIANT_CHUNK_BYTES as u64) as usize;
    let mut bytes = vec![0u8; chunk_len];
    if chunk_len > 0 {
        file.seek(SeekFrom::Start(offset))
            .map_err(|_| "image variant store read failed")?;
        file.read_exact(&mut bytes)
            .map_err(|_| "image variant store read failed")?;
    }
    Ok(json!({
        "totalBytes": total_bytes,
        "dataBase64": STANDARD.encode(bytes),
    }))
}

fn cancel_variant_write(
    state: &mut StoreState,
    dir: &Path,
    write_id: &str,
) -> Result<Value, String> {
    if let Some(write) = state.variant_writes.remove(write_id) {
        if write.dir == dir {
            safe_remove_file(dir, &write.path)?;
        } else {
            state.variant_writes.insert(write_id.to_owned(), write);
            return Err("image variant write belongs to another store".into());
        }
    }
    Ok(json!({ "cancelled": true }))
}

fn remove_variant(dir: &Path, key: &str) -> Result<Value, String> {
    safe_remove_file(dir, &dir.join(variant_file_name(key)))?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn call(store: &mut ImageStore, root: &Path, op: &str, params: Value) -> Result<Value, String> {
        match store.dispatch(root, op, &params)? {
            HostReply::Ready(value) => Ok(value),
            HostReply::Read(job) | HostReply::Join(job) => job(),
        }
    }

    fn directory(root: &Path) -> String {
        root.join("cache")
            .join(STORE_NAME)
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn writes_and_lists_validated_entries_oldest_first() -> Result<(), String> {
        let temp = tempdir().map_err(|error| error.to_string())?;
        let mut store = ImageStore::default();
        let dir = directory(temp.path());
        let first = call(
            &mut store,
            temp.path(),
            "host.imagePreview.write",
            json!({ "dir": dir, "key": "first", "preview": "data:image/png;base64,QQ==" }),
        )?;
        assert_eq!(first["ok"], true);
        std::thread::sleep(std::time::Duration::from_millis(10));
        let second = call(
            &mut store,
            temp.path(),
            "host.imagePreview.write",
            json!({ "dir": dir, "key": "second", "preview": "data:image/jpeg;base64,Qg==" }),
        )?;
        assert_eq!(second["ok"], true);
        let listed = call(
            &mut store,
            temp.path(),
            "host.imagePreview.list",
            json!({ "dir": dir }),
        )?;
        let entries = listed["entries"].as_array().ok_or("missing entries")?;
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["key"], "first");
        assert_eq!(entries[1]["key"], "second");
        Ok(())
    }

    #[test]
    fn rejects_paths_outside_managed_cache_and_invalid_preview_fields() -> Result<(), String> {
        let temp = tempdir().map_err(|error| error.to_string())?;
        let mut store = ImageStore::default();
        assert!(
            store
                .dispatch(
                    temp.path(),
                    "host.imagePreview.list",
                    &json!({ "dir": temp.path().join("outside").to_string_lossy() }),
                )
                .is_err()
        );
        assert!(store
            .dispatch(
                temp.path(),
                "host.imagePreview.write",
                &json!({ "dir": directory(temp.path()), "key": "k", "preview": "https://example.test/x.png" }),
            )
            .is_err());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn ignores_symlinked_store_entries_without_reading_their_targets() -> Result<(), String> {
        use std::os::unix::fs::symlink;

        let temp = tempdir().map_err(|error| error.to_string())?;
        let outside = temp.path().join("outside.json");
        fs::write(
            &outside,
            json!({ "key": "foreign", "preview": "data:image/png;base64,QQ==" }).to_string(),
        )
        .map_err(|error| error.to_string())?;
        let dir = temp.path().join("cache").join(STORE_NAME);
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        let symlink_path = dir.join(store_file_name("foreign"));
        symlink(&outside, &symlink_path).map_err(|error| error.to_string())?;

        let mut store = ImageStore::default();
        let listed = call(
            &mut store,
            temp.path(),
            "host.imagePreview.list",
            json!({ "dir": directory(temp.path()) }),
        )?;
        assert_eq!(listed["entries"].as_array().map(Vec::len), Some(0));
        let outside_contents = fs::read_to_string(&outside).map_err(|error| error.to_string())?;
        assert!(outside_contents.contains("foreign"));
        assert!(
            fs::symlink_metadata(&symlink_path)
                .map_err(|error| error.to_string())?
                .file_type()
                .is_symlink()
        );
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinked_store_directory() -> Result<(), String> {
        use std::os::unix::fs::symlink;

        let temp = tempdir().map_err(|error| error.to_string())?;
        let outside = temp.path().join("outside");
        fs::create_dir(&outside).map_err(|error| error.to_string())?;
        let cache = temp.path().join("cache");
        symlink(&outside, &cache).map_err(|error| error.to_string())?;
        let mut store = ImageStore::default();
        let result = call(
            &mut store,
            temp.path(),
            "host.imagePreview.list",
            json!({ "dir": directory(temp.path()) }),
        );
        assert!(result.is_err());
        assert_eq!(
            fs::read_dir(&outside)
                .map_err(|error| error.to_string())?
                .count(),
            0
        );
        Ok(())
    }

    #[test]
    fn enforces_file_count_retention_during_preload() -> Result<(), String> {
        let temp = tempdir().map_err(|error| error.to_string())?;
        let dir = temp.path().join("cache").join(STORE_NAME);
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        for index in 0..=MAX_ENTRIES {
            let key = format!("retained-{index}");
            let body = serde_json::to_vec(&json!({
                "key": key.clone(),
                "preview": "data:image/png;base64,QQ=="
            }))
            .map_err(|error| error.to_string())?;
            fs::write(dir.join(store_file_name(&key)), body).map_err(|error| error.to_string())?;
        }
        let mut store = ImageStore::default();
        let listed = call(
            &mut store,
            temp.path(),
            "host.imagePreview.list",
            json!({ "dir": directory(temp.path()) }),
        )?;
        let entries = listed["entries"].as_array().ok_or("missing entries")?;
        assert_eq!(entries.len(), MAX_PRELOAD_ENTRIES);
        let logical_bytes = entries
            .iter()
            .map(|entry| {
                entry["key"].as_str().map_or(0, str::len)
                    + entry["preview"].as_str().map_or(0, str::len)
            })
            .sum::<usize>();
        assert!(logical_bytes <= MAX_PRELOAD_BYTES);
        assert!(
            serde_json::to_vec(&listed)
                .map_err(|error| error.to_string())?
                .len()
                <= MAX_PRELOAD_REPLY_BYTES
        );
        let canonical_dir = fs::canonicalize(&dir).map_err(|error| error.to_string())?;
        assert_eq!(collect_files(&canonical_dir)?.len(), MAX_ENTRIES);
        Ok(())
    }

    fn variant_envelope(data: &[u8]) -> Vec<u8> {
        let mime = b"image/webp";
        let mut envelope = Vec::with_capacity(5 + mime.len() + data.len());
        envelope.extend_from_slice(b"PCV1");
        envelope.push(mime.len() as u8);
        envelope.extend_from_slice(mime);
        envelope.extend_from_slice(data);
        envelope
    }

    #[test]
    fn streams_pc_v1_variants_in_bounded_chunks_and_removes_idempotently() -> Result<(), String> {
        let temp = tempdir().map_err(|error| error.to_string())?;
        let mut store = ImageStore::default();
        let key = "blob:variant-large";
        let dir = temp.path().join("cache").join(VARIANT_STORE_NAME);
        let dir_text = dir.to_string_lossy().into_owned();
        let envelope = variant_envelope(&vec![0x5a; MAX_VARIANT_CHUNK_BYTES + 17]);
        let begin = call(
            &mut store,
            temp.path(),
            "host.imageVariant.writeBegin",
            json!({ "dir": dir_text, "key": key, "totalBytes": envelope.len() }),
        )?;
        let write_id = begin["writeId"]
            .as_str()
            .ok_or("missing write id")?
            .to_owned();
        assert_eq!(begin["chunkBytes"], MAX_VARIANT_CHUNK_BYTES);
        for (index, chunk) in envelope.chunks(MAX_VARIANT_CHUNK_BYTES).enumerate() {
            let offset = index * MAX_VARIANT_CHUNK_BYTES;
            let response = call(
                &mut store,
                temp.path(),
                "host.imageVariant.writeChunk",
                json!({
                    "dir": dir_text,
                    "writeId": write_id,
                    "offset": offset,
                    "dataBase64": STANDARD.encode(chunk),
                }),
            )?;
            assert_eq!(response["received"], offset as u64 + chunk.len() as u64);
        }
        assert_eq!(
            call(
                &mut store,
                temp.path(),
                "host.imageVariant.writeCommit",
                json!({ "dir": dir_text, "writeId": write_id }),
            )?["ok"],
            true
        );

        let mut restored = Vec::new();
        let mut offset = 0u64;
        while offset < envelope.len() as u64 {
            let response = call(
                &mut store,
                temp.path(),
                "host.imageVariant.readChunk",
                json!({ "dir": dir_text, "key": key, "offset": offset }),
            )?;
            assert_eq!(response["totalBytes"], envelope.len() as u64);
            let chunk = STANDARD
                .decode(response["dataBase64"].as_str().ok_or("missing chunk")?)
                .map_err(|error| error.to_string())?;
            assert!(!chunk.is_empty());
            offset += chunk.len() as u64;
            restored.extend_from_slice(&chunk);
        }
        assert_eq!(restored, envelope);
        let beyond_end = call(
            &mut store,
            temp.path(),
            "host.imageVariant.readChunk",
            json!({ "dir": dir_text, "key": key, "offset": offset + 9 }),
        )?;
        assert_eq!(beyond_end["totalBytes"], envelope.len() as u64);
        assert_eq!(beyond_end["dataBase64"], "");
        assert_eq!(
            call(
                &mut store,
                temp.path(),
                "host.imageVariant.remove",
                json!({ "dir": dir_text, "key": key }),
            )?["ok"],
            true
        );
        assert!(
            call(
                &mut store,
                temp.path(),
                "host.imageVariant.readChunk",
                json!({ "dir": dir_text, "key": key, "offset": 0 }),
            )?
            .is_null()
        );
        Ok(())
    }

    #[test]
    fn indexes_variant_metadata_and_prunes_orphan_temps_and_overflow() -> Result<(), String> {
        let temp = tempdir().map_err(|error| error.to_string())?;
        let dir = temp.path().join("cache").join(VARIANT_STORE_NAME);
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        let envelope = variant_envelope(b"x");
        for index in 0..=MAX_VARIANT_FILES {
            let key = format!("variant-{index}");
            fs::write(dir.join(variant_file_name(&key)), &envelope)
                .map_err(|error| error.to_string())?;
        }
        let orphan = dir.join(format!(".variant-write-{}.tmp", "a".repeat(32)));
        fs::write(&orphan, b"incomplete").map_err(|error| error.to_string())?;

        let mut store = ImageStore::default();
        let entries = call(
            &mut store,
            temp.path(),
            "host.imageVariant.list",
            json!({ "dir": dir.to_string_lossy() }),
        )?;
        assert_eq!(
            entries["entries"].as_array().map(Vec::len),
            Some(MAX_VARIANT_FILES)
        );
        assert_eq!(
            collect_variants(&fs::canonicalize(&dir).map_err(|error| error.to_string())?)?.len(),
            MAX_VARIANT_FILES
        );
        assert!(!orphan.exists());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn variant_reads_ignore_symlinks_without_exposing_target_bytes() -> Result<(), String> {
        use std::os::unix::fs::symlink;

        let temp = tempdir().map_err(|error| error.to_string())?;
        let dir = temp.path().join("cache").join(VARIANT_STORE_NAME);
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        let outside = temp.path().join("foreign.bin");
        fs::write(&outside, b"secret foreign file").map_err(|error| error.to_string())?;
        let key = "symlinked";
        let link = dir.join(variant_file_name(key));
        symlink(&outside, &link).map_err(|error| error.to_string())?;
        let mut store = ImageStore::default();
        assert!(
            call(
                &mut store,
                temp.path(),
                "host.imageVariant.readChunk",
                json!({ "dir": dir.to_string_lossy(), "key": key, "offset": 0 }),
            )?
            .is_null()
        );
        assert_eq!(
            fs::read(&outside).map_err(|error| error.to_string())?,
            b"secret foreign file"
        );
        assert!(
            fs::symlink_metadata(&link)
                .map_err(|error| error.to_string())?
                .file_type()
                .is_symlink()
        );
        Ok(())
    }
}
