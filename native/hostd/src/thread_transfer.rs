//! Full Git worktree thread-transfer archive streaming (`PCTXFR01`).
//!
//! Replaces the partial stub in [`crate::http_v3::threads`] with full
//! format-v1 streaming archive writing/reading, chunked whole-package
//! SHA-256 upload verification, Git bundle/worktree import with rollback on
//! failure, attachment transfer, and idempotent commit receipts.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use poracode_hostdb_writer::reader::stage_thread_transfer;
use poracode_hostdb_writer::transfer_import::{ImportMode, import_transfer};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::http_v3::{V3DispatchContext, V3Request, V3Response};

pub const THREAD_TRANSFER_VERSION: u64 = 1;
const MAGIC: &[u8; 8] = b"PCTXFR01";
const PREFIX_BYTES: u64 = 12;
const MAX_HEADER_BYTES: u64 = 4 * 1024 * 1024;
pub const THREAD_TRANSFER_CHUNK_MAX_BYTES: usize = 4 * 1024 * 1024;
pub const THREAD_TRANSFER_PACKAGE_MAX_BYTES: u64 = 512 * 1024 * 1024;
const PACKAGE_TOO_LARGE: &str = "Thread transfer package exceeds the 512 MB cap.";
const STAGING_TTL_MS: u128 = 30 * 60 * 1000;
const COMMIT_RECEIPT_TTL_MS: u128 = 10 * 60 * 1000;
const MAX_ACTIVE_PER_DIRECTION: usize = 4;
const MAX_ATTACHMENT_BYTES: u64 = 20 * 1024 * 1024;
const MAX_ATTACHMENTS: usize = 200;
const MAX_PLAN_PROJECTS: usize = 500;
const MAX_PROBED_PROJECTS: usize = 200;
const HOME_PROJECT_ID: &str = "home";

static TRANSFER_MANAGERS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<TransferState>>>>> =
    OnceLock::new();

fn manager_for(base_dir: &Path) -> Arc<Mutex<TransferState>> {
    let key = base_dir.to_path_buf();
    let map = TRANSFER_MANAGERS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    Arc::clone(guard.entry(key).or_insert_with(|| {
        let root_parent = base_dir.join("cache").join("thread-transfers");
        let root = root_parent.join(format!("{}-{}", std::process::id(), Uuid::new_v4()));
        Arc::new(Mutex::new(TransferState::new(root)))
    }))
}

#[derive(Clone)]
struct StagedExport {
    thread_id: String,
    dir: PathBuf,
    package_path: PathBuf,
    result: Value,
    byte_length: u64,
    expires_at_ms: u128,
}

#[derive(Clone)]
struct StagedImport {
    dir: PathBuf,
    package_path: PathBuf,
    total: u64,
    sha256: String,
    received: u64,
    expires_at_ms: u128,
}

#[derive(Clone)]
struct CommitReceipt {
    thread_id: String,
    project_id: String,
    sha256: String,
    byte_length: u64,
    result: Value,
    expires_at_ms: u128,
}

#[derive(Clone, Copy)]
enum Direction {
    Export,
    Import,
}

// A lease prevents concurrent operations on the same staging directory.
// Capacity includes operations which have not published their staged result yet.
struct OperationLease {
    manager: Arc<Mutex<TransferState>>,
    direction: Direction,
    id: String,
    thread_id: Option<String>,
}

impl Drop for OperationLease {
    fn drop(&mut self) {
        let mut manager = self.manager.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(thread_id) = &self.thread_id {
            manager.active_commit_threads.remove(thread_id);
        }
        match self.direction {
            Direction::Export => {
                manager.active_exports.remove(&self.id);
            }
            Direction::Import => {
                manager.active_imports.remove(&self.id);
            }
        }
    }
}

fn acquire_operation(
    base_dir: &Path,
    direction: Direction,
    id: &str,
    creates: bool,
    thread_id: Option<&str>,
) -> Result<OperationLease, V3Response> {
    let manager = manager_for(base_dir);
    {
        let mut state = manager.lock().unwrap_or_else(|p| p.into_inner());
        state.sweep(now_ms());
        let (busy, exists, count) = match direction {
            Direction::Export => (
                state.active_exports.contains(id),
                state.exports.contains_key(id),
                state.exports.len()
                    + state
                        .active_exports
                        .iter()
                        .filter(|key| !state.exports.contains_key(*key))
                        .count(),
            ),
            Direction::Import => (
                state.active_imports.contains(id),
                state.imports.contains_key(id) || state.committed.contains_key(id),
                state.imports.len()
                    + state
                        .active_imports
                        .iter()
                        .filter(|key| !state.imports.contains_key(*key))
                        .count(),
            ),
        };
        if busy || thread_id.is_some_and(|thread| state.active_commit_threads.contains(thread)) {
            return Err(V3Response::error(
                409,
                "thread_transfer_busy",
                "Transfer operation is in progress.",
            ));
        }
        if creates && !exists && count >= MAX_ACTIVE_PER_DIRECTION {
            return Err(V3Response::error(
                429,
                "thread_transfer_limit",
                "Too many active transfers.",
            ));
        }
        if let Some(thread_id) = thread_id {
            state.active_commit_threads.insert(thread_id.to_owned());
        }
        match direction {
            Direction::Export => {
                state.active_exports.insert(id.to_owned());
            }
            Direction::Import => {
                state.active_imports.insert(id.to_owned());
            }
        }
    }
    Ok(OperationLease {
        manager,
        direction,
        id: id.to_owned(),
        thread_id: thread_id.map(str::to_owned),
    })
}

struct TransferState {
    root: PathBuf,
    exports: HashMap<String, StagedExport>,
    imports: HashMap<String, StagedImport>,
    committed: HashMap<String, CommitReceipt>,
    active_exports: HashSet<String>,
    active_imports: HashSet<String>,
    active_commit_threads: HashSet<String>,
}

impl TransferState {
    fn new(root: PathBuf) -> Self {
        let _ = fs::create_dir_all(root.join("exports"));
        let _ = fs::create_dir_all(root.join("imports"));
        Self {
            root,
            exports: HashMap::new(),
            imports: HashMap::new(),
            committed: HashMap::new(),
            active_exports: HashSet::new(),
            active_imports: HashSet::new(),
            active_commit_threads: HashSet::new(),
        }
    }

    fn sweep(&mut self, now: u128) {
        let expired_exports: Vec<String> = self
            .exports
            .iter()
            .filter(|(id, s)| s.expires_at_ms <= now && !self.active_exports.contains(*id))
            .map(|(k, _)| k.clone())
            .collect();
        for id in expired_exports {
            if let Some(staged) = self.exports.remove(&id) {
                let _ = fs::remove_dir_all(&staged.dir);
            }
        }
        let expired_imports: Vec<String> = self
            .imports
            .iter()
            .filter(|(id, s)| s.expires_at_ms <= now && !self.active_imports.contains(*id))
            .map(|(k, _)| k.clone())
            .collect();
        for id in expired_imports {
            if let Some(staged) = self.imports.remove(&id) {
                let _ = fs::remove_dir_all(&staged.dir);
            }
        }
        self.committed.retain(|_, c| c.expires_at_ms > now);
    }
}

pub enum PackagePartSource<'a> {
    Bytes(&'a [u8]),
    File(&'a Path),
}

pub struct PackagePartInput<'a> {
    pub name: &'a str,
    pub source: PackagePartSource<'a>,
}

pub struct WrittenPackage {
    pub byte_length: u64,
    pub sha256: String,
}

struct PackagePartLayout {
    name: String,
    offset: u64,
    length: u64,
    sha256: String,
}

pub struct OpenedPackage {
    path: PathBuf,
    pub header: Value,
    parts: HashMap<String, PackagePartLayout>,
}

fn valid_part_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'.' || *b == b'-')
}

pub fn is_valid_transfer_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() >= 8
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("Failed opening file: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_digest(&hasher.finalize()))
}

fn hex_digest(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn describe_part(part: &PackagePartInput<'_>, remaining: u64) -> Result<(u64, String), String> {
    if !valid_part_name(part.name) {
        return Err(format!("Invalid transfer package part name: {}", part.name));
    }
    match part.source {
        PackagePartSource::Bytes(data) => {
            let len = u64::try_from(data.len()).map_err(|_| "Part too large".to_owned())?;
            if len > remaining {
                return Err(PACKAGE_TOO_LARGE.to_owned());
            }
            Ok((len, hex_digest(&Sha256::digest(data))))
        }
        PackagePartSource::File(path) => {
            let mut file = File::open(path)
                .map_err(|e| format!("Failed reading part file {}: {e}", path.display()))?;
            if file.metadata().map_err(|e| e.to_string())?.len() > remaining {
                return Err(PACKAGE_TOO_LARGE.to_owned());
            }
            let mut hasher = Sha256::new();
            let mut total = 0u64;
            let mut buf = [0u8; 64 * 1024];
            loop {
                let n = file.read(&mut buf).map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
                total = total.saturating_add(n as u64);
                if total > remaining {
                    return Err(PACKAGE_TOO_LARGE.to_owned());
                }
            }
            Ok((total, hex_digest(&hasher.finalize())))
        }
    }
}

/// Stream a `PCTXFR01` transfer archive to `dest_path` (creating new) and
/// return its exact byte length and whole-package SHA-256 hex digest.
pub fn write_thread_transfer_package(
    dest_path: &Path,
    mut header: Map<String, Value>,
    parts: &[PackagePartInput<'_>],
) -> Result<WrittenPackage, String> {
    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut remaining = THREAD_TRANSFER_PACKAGE_MAX_BYTES - PREFIX_BYTES;
    let mut part_entries = Vec::with_capacity(parts.len());
    let mut seen_names = HashSet::new();
    for part in parts {
        if !seen_names.insert(part.name) {
            return Err(format!("Duplicate transfer part: {}", part.name));
        }
        let (length, sha256) = describe_part(part, remaining)?;
        remaining -= length;
        part_entries.push(json!({
            "name": part.name,
            "length": length,
            "sha256": sha256,
        }));
    }
    header.insert("formatVersion".to_owned(), json!(THREAD_TRANSFER_VERSION));
    header.insert("parts".to_owned(), Value::Array(part_entries));
    let header_bytes = serde_json::to_vec(&Value::Object(header)).map_err(|e| e.to_string())?;
    let header_len =
        u32::try_from(header_bytes.len()).map_err(|_| "Package header exceeds 4 GiB".to_owned())?;
    if u64::from(header_len) > remaining {
        return Err(PACKAGE_TOO_LARGE.to_owned());
    }
    if u64::from(header_len) > MAX_HEADER_BYTES {
        return Err("Invalid thread transfer package: header too large".to_owned());
    }

    let mut open = OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    let file = open
        .open(dest_path)
        .map_err(|e| format!("Failed creating transfer package: {e}"))?;
    let mut writer = BufWriter::new(file);
    let mut pkg_hasher = Sha256::new();
    let mut byte_length = 0u64;

    let mut write_tracked = |chunk: &[u8]| -> Result<(), String> {
        if chunk.len() as u64 > THREAD_TRANSFER_PACKAGE_MAX_BYTES - byte_length {
            return Err(PACKAGE_TOO_LARGE.to_owned());
        }
        writer.write_all(chunk).map_err(|e| e.to_string())?;
        pkg_hasher.update(chunk);
        byte_length = byte_length.saturating_add(chunk.len() as u64);
        Ok(())
    };

    write_tracked(MAGIC)?;
    write_tracked(&header_len.to_be_bytes())?;
    write_tracked(&header_bytes)?;

    let mut buf = vec![0u8; 64 * 1024];
    for part in parts {
        match part.source {
            PackagePartSource::Bytes(data) => {
                write_tracked(data)?;
            }
            PackagePartSource::File(path) => {
                let mut f = File::open(path).map_err(|e| e.to_string())?;
                loop {
                    let n = f.read(&mut buf).map_err(|e| e.to_string())?;
                    if n == 0 {
                        break;
                    }
                    write_tracked(&buf[..n])?;
                }
            }
        }
    }

    writer.flush().map_err(|e| e.to_string())?;
    Ok(WrittenPackage {
        byte_length,
        sha256: hex_digest(&pkg_hasher.finalize()),
    })
}

/// Open and structurally validate a `PCTXFR01` transfer archive without
/// reading part payloads into memory.
pub fn open_thread_transfer_package(path: &Path) -> Result<OpenedPackage, String> {
    let mut file = File::open(path).map_err(|e| format!("Invalid thread transfer package: {e}"))?;
    let file_size = file.metadata().map_err(|e| e.to_string())?.len();
    if file_size < PREFIX_BYTES {
        return Err("Invalid thread transfer package: unknown format".to_owned());
    }
    let mut prefix = [0u8; 12];
    file.read_exact(&mut prefix).map_err(|e| e.to_string())?;
    if &prefix[..8] != MAGIC {
        return Err("Invalid thread transfer package: unknown format".to_owned());
    }
    let header_len = u64::from(u32::from_be_bytes([
        prefix[8], prefix[9], prefix[10], prefix[11],
    ]));
    if header_len > MAX_HEADER_BYTES || PREFIX_BYTES.saturating_add(header_len) > file_size {
        return Err("Invalid thread transfer package: header out of bounds".to_owned());
    }
    let mut header_bytes = vec![0u8; header_len as usize];
    file.read_exact(&mut header_bytes)
        .map_err(|e| e.to_string())?;
    let header: Value = serde_json::from_slice(&header_bytes)
        .map_err(|_| "Invalid thread transfer package: unreadable header".to_owned())?;
    if header.get("formatVersion").and_then(Value::as_u64) != Some(THREAD_TRANSFER_VERSION) {
        return Err("Invalid thread transfer package: unreadable header".to_owned());
    }
    let parts_arr = header
        .get("parts")
        .and_then(Value::as_array)
        .ok_or_else(|| "Invalid thread transfer package: unreadable header".to_owned())?;
    if parts_arr.len() > 256 {
        return Err("Invalid thread transfer package: unreadable header".to_owned());
    }

    let mut offset = PREFIX_BYTES + header_len;
    let mut parts = HashMap::with_capacity(parts_arr.len());
    for entry in parts_arr {
        let Some(name) = entry
            .get("name")
            .and_then(Value::as_str)
            .filter(|n| valid_part_name(n))
        else {
            return Err("Invalid thread transfer package: unreadable header".to_owned());
        };
        if parts.contains_key(name) {
            return Err("Invalid thread transfer package: duplicate part".to_owned());
        }
        let Some(length) = entry.get("length").and_then(Value::as_u64) else {
            return Err("Invalid thread transfer package: unreadable header".to_owned());
        };
        let Some(sha256) = entry
            .get("sha256")
            .and_then(Value::as_str)
            .filter(|s| is_sha256_hex(s))
        else {
            return Err("Invalid thread transfer package: unreadable header".to_owned());
        };
        let Some(end) = offset.checked_add(length).filter(|e| *e <= file_size) else {
            return Err("Invalid thread transfer package: layout does not match the file".into());
        };
        parts.insert(
            name.to_owned(),
            PackagePartLayout {
                name: name.to_owned(),
                offset,
                length,
                sha256: sha256.to_ascii_lowercase(),
            },
        );
        offset = end;
    }
    if offset != file_size {
        return Err("Invalid thread transfer package: layout does not match the file".to_owned());
    }
    Ok(OpenedPackage {
        path: path.to_path_buf(),
        header,
        parts,
    })
}

impl OpenedPackage {
    pub fn read_part(&self, name: &str, max_bytes: u64) -> Result<Vec<u8>, String> {
        let layout = self
            .parts
            .get(name)
            .ok_or_else(|| format!("Invalid thread transfer package: missing part {name}"))?;
        if layout.length > max_bytes {
            return Err(format!(
                "Invalid thread transfer package: part {name} too large"
            ));
        }
        let mut file = File::open(&self.path).map_err(|e| e.to_string())?;
        file.seek(SeekFrom::Start(layout.offset))
            .map_err(|e| e.to_string())?;
        let mut data = vec![0u8; layout.length as usize];
        file.read_exact(&mut data).map_err(|e| e.to_string())?;
        let actual = hex_digest(&Sha256::digest(&data));
        if actual != layout.sha256 {
            return Err(format!(
                "Invalid thread transfer package: part {} is corrupt",
                layout.name
            ));
        }
        Ok(data)
    }

    pub fn copy_part_to_file(&self, name: &str, dest: &Path) -> Result<(), String> {
        let layout = self
            .parts
            .get(name)
            .ok_or_else(|| format!("Invalid thread transfer package: missing part {name}"))?;
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut src = File::open(&self.path).map_err(|e| e.to_string())?;
        src.seek(SeekFrom::Start(layout.offset))
            .map_err(|e| e.to_string())?;
        let mut out = File::create(dest).map_err(|e| e.to_string())?;
        let mut hasher = Sha256::new();
        let mut remaining = layout.length;
        let mut buf = vec![0u8; 64 * 1024];
        while remaining > 0 {
            let chunk = remaining.min(buf.len() as u64) as usize;
            src.read_exact(&mut buf[..chunk])
                .map_err(|e| e.to_string())?;
            hasher.update(&buf[..chunk]);
            out.write_all(&buf[..chunk]).map_err(|e| e.to_string())?;
            remaining -= chunk as u64;
        }
        out.flush().map_err(|e| e.to_string())?;
        let actual = hex_digest(&hasher.finalize());
        if actual != layout.sha256 {
            let _ = fs::remove_file(dest);
            return Err(format!(
                "Invalid thread transfer package: part {} is corrupt",
                layout.name
            ));
        }
        Ok(())
    }
}

pub fn handle_command(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(action) = body
        .get("kind")
        .or_else(|| body.get("action"))
        .and_then(Value::as_str)
    else {
        return V3Response::error(400, "invalid_request", "Transfer command kind is required.");
    };
    let _operation = if let Some(base_dir) = ctx.base_dir {
        let direction = match action {
            "export" | "read" | "release" => Some(Direction::Export),
            "commit" | "abort" => Some(Direction::Import),
            _ => None,
        };
        if let (Some(direction), Some(id)) =
            (direction, body.get("transferId").and_then(Value::as_str))
        {
            if !is_valid_transfer_id(id) {
                return V3Response::error(400, "invalid_request", "Invalid transferId.");
            }
            let thread_id = if action == "commit" {
                body.get("threadId").and_then(Value::as_str)
            } else {
                None
            };
            match acquire_operation(base_dir, direction, id, action == "export", thread_id) {
                Ok(lease) => Some(lease),
                Err(response) => return response,
            }
        } else {
            None
        }
    } else {
        None
    };
    match action {
        "describe" => cmd_describe(ctx, &body),
        "plan" => cmd_plan(ctx, &body),
        "export" => cmd_export(ctx, &body),
        "read" => cmd_read(ctx, &body),
        "release" => cmd_release(ctx, &body),
        "commit" => cmd_commit(ctx, &body),
        "abort" => cmd_abort(ctx, &body),
        _ => V3Response::error(
            400,
            "invalid_request",
            "Unsupported thread transfer command.",
        ),
    }
}

pub fn handle_upload(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let Some(base_dir) = ctx.base_dir else {
        return V3Response::error(
            503,
            "transfer_unavailable",
            "Host base directory is not configured.",
        );
    };
    let transfer_id = match V3DispatchContext::path_param(params, "transferId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !is_valid_transfer_id(transfer_id) {
        return V3Response::error(400, "invalid_request", "Invalid transferId.");
    }
    let _operation = match acquire_operation(base_dir, Direction::Import, transfer_id, true, None) {
        Ok(lease) => lease,
        Err(response) => return response,
    };
    if req.body.is_empty() {
        return V3Response::error(400, "invalid_request", "Upload chunk size is invalid.");
    }
    if req.body.len() > THREAD_TRANSFER_CHUNK_MAX_BYTES {
        return V3Response::error(
            413,
            "thread_transfer_chunk_too_large",
            "Upload chunk is too large.",
        );
    }

    let Some(offset_i64) = req.query_i64("offset") else {
        return V3Response::error(400, "invalid_request", "Invalid upload offset.");
    };
    let Ok(offset) = u64::try_from(offset_i64) else {
        return V3Response::error(400, "invalid_request", "Invalid upload offset.");
    };
    let Some(total_i64) = req.query_i64("total") else {
        return V3Response::error(400, "invalid_request", "Invalid upload total.");
    };
    let Ok(total) = u64::try_from(total_i64) else {
        return V3Response::error(400, "invalid_request", "Invalid upload total.");
    };
    if total == 0 || total > THREAD_TRANSFER_PACKAGE_MAX_BYTES {
        return V3Response::error(400, "invalid_request", "Invalid upload total.");
    }
    let Some(pkg_sha) = req
        .query_param("sha256")
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| is_sha256_hex(s))
    else {
        return V3Response::error(400, "invalid_request", "Invalid upload sha256.");
    };

    let end = offset.saturating_add(req.body.len() as u64);
    if end > total {
        return V3Response::error(
            409,
            "thread_transfer_out_of_order",
            "Upload exceeds the declared length.",
        );
    }
    if let Some(chunk_sha) = req.query_param("chunkSha256") {
        let actual_chunk_sha = hex_digest(&Sha256::digest(req.body));
        if !actual_chunk_sha.eq_ignore_ascii_case(chunk_sha) {
            return V3Response::error(400, "checksum_mismatch", "Chunk SHA-256 mismatch.");
        }
    }

    let mgr_arc = manager_for(base_dir);
    let mut mgr = mgr_arc.lock().unwrap_or_else(|p| p.into_inner());
    let now = now_ms();
    mgr.sweep(now);

    if let Some(receipt) = mgr.committed.get(transfer_id) {
        if receipt.sha256 != pkg_sha || receipt.byte_length != total {
            return V3Response::error(
                409,
                "thread_transfer_mismatch",
                "The upload does not match the previous transfer.",
            );
        }
        return V3Response::json(200, json!({ "received": total }));
    }

    let is_new = !mgr.imports.contains_key(transfer_id);
    if is_new {
        if offset != 0 {
            return V3Response::error(410, "thread_transfer_expired", "Transfer upload expired.");
        }
        if mgr.imports.len() >= MAX_ACTIVE_PER_DIRECTION {
            return V3Response::error(429, "thread_transfer_limit", "Too many active transfers.");
        }
        let dir = mgr.root.join("imports").join(Uuid::new_v4().to_string());
        if fs::create_dir(&dir).is_err() {
            return V3Response::error(
                500,
                "transfer_failed",
                "Cannot create transfer staging dir.",
            );
        }
        mgr.imports.insert(
            transfer_id.to_owned(),
            StagedImport {
                package_path: dir.join("package.bin"),
                dir,
                total,
                sha256: pkg_sha.clone(),
                received: 0,
                expires_at_ms: now + STAGING_TTL_MS,
            },
        );
    }

    let Some(staged) = mgr.imports.get_mut(transfer_id) else {
        return V3Response::error(500, "transfer_failed", "Transfer state disappeared.");
    };
    if staged.total != total || staged.sha256 != pkg_sha {
        return V3Response::error(
            409,
            "thread_transfer_mismatch",
            "The upload does not match.",
        );
    }

    if end <= staged.received {
        return V3Response::json(200, json!({ "received": staged.received }));
    }
    if offset != staged.received {
        return V3Response::error(
            409,
            "thread_transfer_out_of_order",
            "The upload chunk is out of order.",
        );
    }

    // The operation lease excludes abort, expiry and other writers for this ID.
    let path = staged.package_path.clone();
    drop(mgr);
    let write_res = (|| -> std::io::Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(offset == 0);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut f = options.open(&path)?;
        f.seek(SeekFrom::Start(offset))?;
        f.write_all(req.body)?;
        f.flush()
    })();
    let mut mgr = mgr_arc.lock().unwrap_or_else(|p| p.into_inner());
    if write_res.is_err() {
        if let Some(failed) = mgr.imports.remove(transfer_id) {
            drop(mgr);
            let _ = fs::remove_dir_all(failed.dir);
        }
        return V3Response::error(500, "transfer_failed", "Upload write failed.");
    }
    let Some(staged) = mgr.imports.get_mut(transfer_id) else {
        return V3Response::error(410, "thread_transfer_expired", "Transfer upload expired.");
    };

    staged.received = end;
    staged.expires_at_ms = now + STAGING_TTL_MS;
    V3Response::json(200, json!({ "received": staged.received }))
}

fn cmd_describe(ctx: &V3DispatchContext<'_>, body: &Value) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let Some(thread_id) = body.get("threadId").and_then(Value::as_str) else {
        return V3Response::error(400, "invalid_request", "threadId is required.");
    };
    let (thread, project) = match require_source(db, thread_id) {
        Ok(pair) => pair,
        Err(resp) => return resp,
    };
    let location = thread_location(&thread, &project);
    let home = project.get("id").and_then(Value::as_str) == Some(HOME_PROJECT_ID);
    let mode = thread
        .get("presentationMode")
        .and_then(Value::as_str)
        .unwrap_or("terminal");
    let status = thread
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("inactive");
    let blocker = if mode != "gui" {
        Some("not_chat")
    } else if !can_transfer_status(status) {
        Some("busy")
    } else if !home && location.get("kind").and_then(Value::as_str) == Some("wsl") {
        Some("unsupported_location")
    } else {
        None
    };

    let mut git = Value::Null;
    if !home && location.get("kind").and_then(Value::as_str) != Some("wsl") {
        match ctx.call_supervisor(
            "threadTransferInspectGit",
            json!({ "projectLocation": location }),
        ) {
            Ok(insp) if insp.get("repository").and_then(Value::as_bool) == Some(true) => {
                let mut g = Map::new();
                if let Some(b) = insp.get("branch").and_then(Value::as_str) {
                    g.insert("branch".to_owned(), json!(b));
                }
                if let Some(h) = insp.get("head").and_then(Value::as_str) {
                    g.insert("head".to_owned(), json!(h));
                }
                g.insert(
                    "changedFiles".to_owned(),
                    json!(
                        insp.get("changedFiles")
                            .and_then(Value::as_u64)
                            .unwrap_or(0)
                    ),
                );
                g.insert(
                    "repoIdentities".to_owned(),
                    insp.get("repoIdentities")
                        .cloned()
                        .unwrap_or_else(|| json!([])),
                );
                git = Value::Object(g);
            }
            _ => {}
        }
    }

    let mut source = Map::new();
    source.insert("threadId".to_owned(), json!(thread_id));
    source.insert(
        "title".to_owned(),
        json!(
            thread
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("Thread")
        ),
    );
    source.insert(
        "agentKind".to_owned(),
        json!(
            thread
                .get("agentKind")
                .and_then(Value::as_str)
                .unwrap_or("claude")
        ),
    );
    source.insert("presentationMode".to_owned(), json!(mode));
    if let Some(b) = blocker {
        source.insert("blocker".to_owned(), json!(b));
    }
    source.insert("git".to_owned(), git);

    V3Response::json(200, json!({ "kind": "describe", "source": source }))
}

fn cmd_plan(ctx: &V3DispatchContext<'_>, body: &Value) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let all_projects = match db.projects() {
        Ok(Value::Array(arr)) => arr,
        _ => Vec::new(),
    };
    let req_project_id = body.get("projectId").and_then(Value::as_str);
    let projects: Vec<Value> = if let Some(pid) = req_project_id {
        all_projects
            .into_iter()
            .filter(|p| p.get("id").and_then(Value::as_str) == Some(pid))
            .collect()
    } else {
        all_projects.into_iter().take(MAX_PLAN_PROJECTS).collect()
    };

    let probed: Vec<&Value> = projects
        .iter()
        .filter(|p| {
            p.get("id").and_then(Value::as_str) != Some(HOME_PROJECT_ID)
                && p.pointer("/location/kind").and_then(Value::as_str) != Some("wsl")
        })
        .take(MAX_PROBED_PROJECTS)
        .collect();

    let mut repo_map: HashMap<String, (bool, Vec<String>)> = HashMap::new();
    if !probed.is_empty() {
        let locs: Vec<Value> = probed
            .iter()
            .filter_map(|p| p.get("location").cloned())
            .collect();
        if let Ok(probe_res) = ctx.call_supervisor(
            "threadTransferRepoProbe",
            json!({ "projectLocations": locs }),
        ) && let Some(repos) = probe_res.get("repositories").and_then(Value::as_array)
        {
            for (proj, repo) in probed.iter().zip(repos.iter()) {
                if let Some(pid) = proj.get("id").and_then(Value::as_str) {
                    let is_repo = repo.get("repository").and_then(Value::as_bool) == Some(true);
                    let ids = repo
                        .get("repoIdentities")
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .filter_map(|v| v.as_str().map(str::to_owned))
                                .collect()
                        })
                        .unwrap_or_default();
                    repo_map.insert(pid.to_owned(), (is_repo, ids));
                }
            }
        }
    }

    let wanted: HashSet<String> = body
        .get("repoIdentities")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();

    let mut planned = Vec::with_capacity(projects.len());
    for proj in &projects {
        let pid = proj.get("id").and_then(Value::as_str).unwrap_or("");
        let name = proj.get("name").and_then(Value::as_str).unwrap_or("");
        let (is_git, ids) = repo_map
            .get(pid)
            .cloned()
            .unwrap_or_else(|| (false, Vec::new()));
        let matched = ids.iter().any(|id| wanted.contains(id));
        planned.push(json!({
            "projectId": pid,
            "name": name,
            "matched": matched,
            "git": is_git,
        }));
    }

    let selected_id = if let Some(pid) = req_project_id {
        planned
            .iter()
            .find(|p| p.get("projectId").and_then(Value::as_str) == Some(pid))
            .and_then(|p| p.get("projectId").and_then(Value::as_str))
            .map(str::to_owned)
    } else {
        planned
            .iter()
            .find(|p| p.get("matched").and_then(Value::as_bool) == Some(true))
            .and_then(|p| p.get("projectId").and_then(Value::as_str))
            .map(str::to_owned)
    };

    let mut haves = Vec::new();
    if let Some(ref sel_pid) = selected_id
        && repo_map.get(sel_pid).is_some_and(|(is_git, _)| *is_git)
        && let Some(sel_proj) = projects
            .iter()
            .find(|p| p.get("id").and_then(Value::as_str) == Some(sel_pid.as_str()))
        && let Ok(res) = ctx.call_supervisor(
            "threadTransferGitHaves",
            json!({ "projectLocation": sel_proj["location"] }),
        )
        && let Some(arr) = res.get("haves").and_then(Value::as_array)
    {
        haves = arr.clone();
    }

    let mut out = Map::new();
    out.insert("kind".to_owned(), json!("plan"));
    out.insert("projects".to_owned(), Value::Array(planned));
    if let Some(sel) = selected_id {
        out.insert("selectedProjectId".to_owned(), json!(sel));
    }
    out.insert("haves".to_owned(), Value::Array(haves));
    V3Response::json(200, Value::Object(out))
}

fn cmd_export(ctx: &V3DispatchContext<'_>, body: &Value) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let Some(base_dir) = ctx.base_dir else {
        return V3Response::error(
            503,
            "transfer_unavailable",
            "Host base directory is missing.",
        );
    };
    let Some(transfer_id) = body.get("transferId").and_then(Value::as_str) else {
        return V3Response::error(400, "invalid_request", "transferId is required.");
    };
    if !is_valid_transfer_id(transfer_id) {
        return V3Response::error(400, "invalid_request", "Invalid transferId.");
    }
    let Some(thread_id) = body.get("threadId").and_then(Value::as_str) else {
        return V3Response::error(400, "invalid_request", "threadId is required.");
    };
    let haves = body
        .get("haves")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mgr_arc = manager_for(base_dir);
    let stage_root = {
        let mut mgr = mgr_arc.lock().unwrap_or_else(|p| p.into_inner());
        let now = now_ms();
        mgr.sweep(now);
        if let Some(existing) = mgr.exports.get_mut(transfer_id) {
            if existing.thread_id != thread_id {
                return V3Response::error(
                    409,
                    "thread_transfer_mismatch",
                    "Transfer id already in use.",
                );
            }
            existing.expires_at_ms = now + STAGING_TTL_MS;
            return V3Response::json(200, existing.result.clone());
        }
        if mgr.exports.len() >= MAX_ACTIVE_PER_DIRECTION {
            return V3Response::error(429, "thread_transfer_limit", "Too many active exports.");
        }
        mgr.root.clone()
    };

    let (thread, project) = match require_source(db, thread_id) {
        Ok(pair) => pair,
        Err(resp) => return resp,
    };
    let location = thread_location(&thread, &project);
    let home = project.get("id").and_then(Value::as_str) == Some(HOME_PROJECT_ID);
    if thread.get("presentationMode").and_then(Value::as_str) != Some("gui") {
        return V3Response::error(
            409,
            "thread_transfer_not_chat",
            "Only chat threads can move.",
        );
    }
    let status = thread
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("inactive");
    if !can_transfer_status(status) {
        return V3Response::error(409, "thread_transfer_busy", "Thread is currently busy.");
    }
    if !home && location.get("kind").and_then(Value::as_str) == Some("wsl") {
        return V3Response::error(
            409,
            "thread_transfer_unsupported_location",
            "WSL workspaces cannot move.",
        );
    }

    let dir = stage_root.join("exports").join(Uuid::new_v4().to_string());
    if fs::create_dir(&dir).is_err() {
        return V3Response::error(500, "transfer_failed", "Failed creating export dir.");
    }
    let items_path = dir.join("items.json.gz");
    let db_path = base_dir.join("state.sqlite");

    let stage_res = stage_thread_transfer(
        &db_path,
        &json!({
            "threadId": thread_id,
            "itemsGzipPath": items_path.to_string_lossy(),
        }),
    );
    let snapshot = match stage_res {
        Ok(Value::Null) => {
            let _ = fs::remove_dir_all(&dir);
            return V3Response::error(
                409,
                "thread_transfer_no_history",
                "Thread has no settled history.",
            );
        }
        Ok(val) => val,
        Err(err) => {
            let _ = fs::remove_dir_all(&dir);
            return V3Response::error(422, "thread_transfer_failed", &err.message);
        }
    };

    let through_item_id = snapshot
        .get("throughItemId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let item_count = snapshot
        .get("itemCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let turns = snapshot
        .get("turns")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let candidate_paths: Vec<String> = snapshot
        .get("attachmentCandidatePaths")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();

    let mut git_header: Value = Value::Null;
    let mut git_summary: Value = Value::Null;
    let mut bundle_file: Option<PathBuf> = None;

    let repository = if home {
        false
    } else {
        match ctx.call_supervisor(
            "threadTransferInspectGit",
            json!({"projectLocation": location}),
        ) {
            Ok(inspection) => match inspection["repository"].as_bool() {
                Some(repository) => repository,
                None => {
                    let _ = fs::remove_dir_all(&dir);
                    return V3Response::error(
                        502,
                        "thread_transfer_git_failed",
                        "Git inspection did not return repository status.",
                    );
                }
            },
            Err(response) => {
                let _ = fs::remove_dir_all(&dir);
                return response;
            }
        }
    };
    if repository {
        let bundle_path = dir.join("repo.bundle");
        match ctx.call_supervisor(
            "threadTransferExportGit",
            json!({
                "projectLocation": location,
                "transferId": transfer_id,
                "haves": haves,
                "bundlePath": bundle_path.to_string_lossy(),
            }),
        ) {
            Ok(exported) => {
                let written_bytes = exported
                    .get("bundleBytes")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let has_bundle = written_bytes > 0;
                if has_bundle {
                    bundle_file = Some(bundle_path);
                }
                let mut gh = exported.as_object().cloned().unwrap_or_default();
                gh.remove("bundleBytes");
                gh.insert("bundle".to_owned(), json!(has_bundle));
                git_header = Value::Object(gh);

                let basis_count = exported
                    .get("basis")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len);
                let mut gs = Map::new();
                if let Some(b) = exported.get("branch").cloned() {
                    gs.insert("branch".to_owned(), b);
                }
                if let Some(h) = exported.get("head").cloned() {
                    gs.insert("head".to_owned(), h);
                }
                gs.insert(
                    "changedFiles".to_owned(),
                    json!(
                        exported
                            .get("changedFiles")
                            .and_then(Value::as_u64)
                            .unwrap_or(0)
                    ),
                );
                gs.insert("basisCount".to_owned(), json!(basis_count));
                gs.insert("bundleBytes".to_owned(), json!(written_bytes));
                git_summary = Value::Object(gs);
            }
            Err(resp) => {
                let _ = fs::remove_dir_all(&dir);
                return resp;
            }
        }
    }

    let attachments_dir = base_dir.join("attachments");
    let attachments = match collect_owned_attachments(&candidate_paths, &attachments_dir) {
        Ok(files) => files,
        Err(message) => {
            let _ = fs::remove_dir_all(&dir);
            return V3Response::error(409, "thread_transfer_attachment_unavailable", message);
        }
    };
    let attachment_meta: Vec<Value> = attachments
        .iter()
        .enumerate()
        .map(|(i, (src, name, _))| {
            json!({
                "part": format!("attachment-{i}"),
                "fileName": name,
                "sourcePath": src,
            })
        })
        .collect();

    let mut header = Map::new();
    header.insert("createdAt".to_owned(), json!(iso_now()));
    header.insert(
        "source".to_owned(),
        json!({
            "hostId": ctx.desktop_id,
            "hostLabel": ctx.host_label,
            "appVersion": ctx.app_version,
        }),
    );
    let mut header_thread = Map::new();
    header_thread.insert("id".to_owned(), json!(thread_id));
    header_thread.insert(
        "title".to_owned(),
        json!(
            thread
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("Thread")
        ),
    );
    header_thread.insert(
        "agentKind".to_owned(),
        json!(
            thread
                .get("agentKind")
                .and_then(Value::as_str)
                .unwrap_or("claude")
        ),
    );
    header_thread.insert(
        "config".to_owned(),
        transferable_thread_config(thread.get("config").unwrap_or(&json!({}))),
    );
    header_thread.insert("presentationMode".to_owned(), json!("gui"));
    header_thread.insert(
        "createdAt".to_owned(),
        json!(
            thread
                .get("createdAt")
                .and_then(Value::as_str)
                .unwrap_or("1970-01-01T00:00:00.000Z")
        ),
    );
    header_thread.insert(
        "starred".to_owned(),
        json!(
            thread
                .get("starred")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        ),
    );
    if let Some(wd) = location.get("path").or_else(|| location.get("linuxPath")) {
        header_thread.insert("workingDirectory".to_owned(), wd.clone());
    }
    header.insert("thread".to_owned(), Value::Object(header_thread));
    header.insert(
        "transcript".to_owned(),
        json!({
            "throughItemId": through_item_id,
            "turns": turns,
        }),
    );
    header.insert("git".to_owned(), git_header);
    header.insert("attachments".to_owned(), Value::Array(attachment_meta));

    let att_names: Vec<String> = (0..attachments.len())
        .map(|i| format!("attachment-{i}"))
        .collect();
    let mut part_inputs: Vec<PackagePartInput<'_>> = vec![PackagePartInput {
        name: "items",
        source: PackagePartSource::File(&items_path),
    }];
    if let Some(ref bpath) = bundle_file {
        part_inputs.push(PackagePartInput {
            name: "bundle",
            source: PackagePartSource::File(bpath),
        });
    }
    for (idx, (_, _, real_file)) in attachments.iter().enumerate() {
        part_inputs.push(PackagePartInput {
            name: &att_names[idx],
            source: PackagePartSource::File(real_file),
        });
    }

    let package_path = dir.join("package.bin");
    let written = match write_thread_transfer_package(&package_path, header, &part_inputs) {
        Ok(w) => w,
        Err(err) if err == PACKAGE_TOO_LARGE => {
            let _ = fs::remove_dir_all(&dir);
            return V3Response::error(413, "thread_transfer_too_large", PACKAGE_TOO_LARGE);
        }
        Err(err) => {
            let _ = fs::remove_dir_all(&dir);
            return V3Response::error(500, "thread_transfer_failed", &err);
        }
    };
    let _ = fs::remove_file(&items_path);
    if let Some(ref bpath) = bundle_file {
        let _ = fs::remove_file(bpath);
    }

    let turn_count = turns.len() as u64;
    let result = json!({
        "kind": "export",
        "transferId": transfer_id,
        "byteLength": written.byte_length,
        "sha256": written.sha256,
        "summary": {
            "itemCount": item_count,
            "turnCount": turn_count,
            "attachmentCount": attachments.len(),
            "git": git_summary,
        },
    });

    let mut mgr = mgr_arc.lock().unwrap_or_else(|p| p.into_inner());
    let now = now_ms();
    mgr.exports.insert(
        transfer_id.to_owned(),
        StagedExport {
            thread_id: thread_id.to_owned(),
            dir,
            package_path,
            result: result.clone(),
            byte_length: written.byte_length,
            expires_at_ms: now + STAGING_TTL_MS,
        },
    );
    V3Response::json(200, result)
}

fn cmd_read(ctx: &V3DispatchContext<'_>, body: &Value) -> V3Response {
    let Some(base_dir) = ctx.base_dir else {
        return V3Response::error(
            503,
            "transfer_unavailable",
            "Host base directory is missing.",
        );
    };
    let Some(transfer_id) = body.get("transferId").and_then(Value::as_str) else {
        return V3Response::error(400, "invalid_request", "transferId is required.");
    };
    let Some(offset) = body.get("offset").and_then(Value::as_u64) else {
        return V3Response::error(400, "invalid_request", "offset is required.");
    };
    let Some(req_len) = body
        .get("length")
        .and_then(Value::as_u64)
        .filter(|l| *l >= 1 && *l <= THREAD_TRANSFER_CHUNK_MAX_BYTES as u64)
    else {
        return V3Response::error(400, "invalid_request", "Invalid chunk length.");
    };

    let mgr_arc = manager_for(base_dir);
    let (pkg_path, byte_length) = {
        let mut mgr = mgr_arc.lock().unwrap_or_else(|p| p.into_inner());
        let now = now_ms();
        mgr.sweep(now);
        let Some(staged) = mgr.exports.get_mut(transfer_id) else {
            return V3Response::error(410, "thread_transfer_expired", "Transfer expired.");
        };
        if offset > staged.byte_length {
            return V3Response::error(400, "invalid_request", "Read offset past package end.");
        }
        staged.expires_at_ms = now + STAGING_TTL_MS;
        (staged.package_path.clone(), staged.byte_length)
    };

    let to_read = req_len.min(byte_length.saturating_sub(offset)) as usize;
    let mut buf = vec![0u8; to_read];
    let read_res = (|| -> Result<(), String> {
        let mut f = File::open(&pkg_path).map_err(|e| e.to_string())?;
        f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
        if to_read > 0 {
            f.read_exact(&mut buf).map_err(|e| e.to_string())?;
        }
        Ok(())
    })();
    if let Err(err) = read_res {
        return V3Response::error(500, "transfer_failed", &err);
    }
    V3Response::json(
        200,
        json!({
            "kind": "read",
            "offset": offset,
            "data": STANDARD.encode(&buf),
        }),
    )
}

fn cmd_commit(ctx: &V3DispatchContext<'_>, body: &Value) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let Some(base_dir) = ctx.base_dir else {
        return V3Response::error(
            503,
            "transfer_unavailable",
            "Host base directory is missing.",
        );
    };
    let Some(transfer_id) = body.get("transferId").and_then(Value::as_str) else {
        return V3Response::error(400, "invalid_request", "transferId is required.");
    };
    if !is_valid_transfer_id(transfer_id) {
        return V3Response::error(400, "invalid_request", "Invalid transferId.");
    }
    let Some(thread_id) = body.get("threadId").and_then(Value::as_str) else {
        return V3Response::error(400, "invalid_request", "threadId is required.");
    };
    let Some(project_id) = body.get("projectId").and_then(Value::as_str) else {
        return V3Response::error(400, "invalid_request", "projectId is required.");
    };
    let Some(expected_len) = body
        .get("byteLength")
        .and_then(Value::as_u64)
        .filter(|l| *l >= 1 && *l <= THREAD_TRANSFER_PACKAGE_MAX_BYTES)
    else {
        return V3Response::error(400, "invalid_request", "Invalid byteLength.");
    };
    let Some(expected_sha) = body
        .get("sha256")
        .and_then(Value::as_str)
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| is_sha256_hex(s))
    else {
        return V3Response::error(400, "invalid_request", "Invalid sha256.");
    };

    let mgr_arc = manager_for(base_dir);
    {
        let mut mgr = mgr_arc.lock().unwrap_or_else(|p| p.into_inner());
        let now = now_ms();
        mgr.sweep(now);
        if let Some(receipt) = mgr.committed.get(transfer_id) {
            if receipt.thread_id != thread_id
                || receipt.project_id != project_id
                || receipt.sha256 != expected_sha
                || receipt.byte_length != expected_len
            {
                return V3Response::error(
                    409,
                    "thread_transfer_mismatch",
                    "The commit does not match the previous transfer.",
                );
            }
            let mut replayed = receipt.result.clone();
            if let Some(obj) = replayed.as_object_mut() {
                obj.insert("replayed".to_owned(), json!(true));
            }
            return V3Response::json(200, replayed);
        }
    }

    if let Ok(existing_val) = db.execute_op("read_transfer_source", &json!({ "id": thread_id }))
        && let Some(existing_thread) = existing_val.get("thread").filter(|v| !v.is_null())
    {
        if existing_thread
            .pointer("/forkedFrom/transfer/transferId")
            .and_then(Value::as_str)
            == Some(transfer_id)
        {
            if existing_thread.get("projectId").and_then(Value::as_str) != Some(project_id)
                || existing_thread
                    .pointer("/forkedFrom/transfer/sha256")
                    .and_then(Value::as_str)
                    != Some(expected_sha.as_str())
                || existing_thread
                    .pointer("/forkedFrom/transfer/byteLength")
                    .and_then(Value::as_u64)
                    != Some(expected_len)
            {
                return V3Response::error(
                    409,
                    "thread_transfer_mismatch",
                    "The commit does not match the previous transfer.",
                );
            }
            let mut out = Map::new();
            out.insert("kind".to_owned(), json!("commit"));
            out.insert("thread".to_owned(), existing_thread.clone());
            if let Some(wp) = existing_thread.get("worktreePath").cloned() {
                out.insert("worktreePath".to_owned(), wp);
            }
            if let Some(wb) = existing_thread.get("worktreeBranch").cloned() {
                out.insert("branch".to_owned(), wb);
            }
            out.insert("branchRenamed".to_owned(), json!(false));
            out.insert("replayed".to_owned(), json!(true));
            return V3Response::json(200, Value::Object(out));
        }
        return V3Response::error(409, "thread_already_exists", "Thread already exists.");
    }

    let staged = {
        let mgr = mgr_arc.lock().unwrap_or_else(|p| p.into_inner());
        mgr.imports.get(transfer_id).cloned()
    };
    let Some(staged) = staged else {
        return V3Response::error(410, "thread_transfer_expired", "Transfer expired.");
    };
    if staged.received != staged.total
        || staged.total != expected_len
        || staged.sha256 != expected_sha
    {
        return V3Response::error(
            409,
            "thread_transfer_incomplete",
            "The upload is incomplete.",
        );
    }

    let Ok(actual_sha) = sha256_file(&staged.package_path) else {
        return V3Response::error(500, "transfer_failed", "Failed reading staged package.");
    };
    if actual_sha != staged.sha256 {
        return V3Response::error(
            400,
            "thread_transfer_invalid_package",
            "Package SHA-256 mismatch.",
        );
    }

    let pkg = match open_thread_transfer_package(&staged.package_path) {
        Ok(p) => p,
        Err(err) => {
            return V3Response::error(400, "thread_transfer_invalid_package", &err);
        }
    };

    let project = match find_project(db, project_id) {
        Some(p) => p,
        None => return V3Response::error(404, "project_not_found", "Project not found."),
    };
    let project_location = project
        .get("location")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let home = project.get("id").and_then(Value::as_str) == Some(HOME_PROJECT_ID);
    let has_git = pkg.header.get("git").is_some_and(|g| !g.is_null());
    if has_git && (home || project_location.get("kind").and_then(Value::as_str) == Some("wsl")) {
        let (code, msg) = if project_location.get("kind").and_then(Value::as_str) == Some("wsl") {
            (
                "thread_transfer_unsupported_location",
                "WSL workspaces are not supported.",
            )
        } else {
            (
                "thread_transfer_target_not_git",
                "Home project cannot receive a Git worktree.",
            )
        };
        return V3Response::error(409, code, msg);
    }

    let mut saved_attachments: Vec<PathBuf> = Vec::new();
    let mut moved_paths: HashMap<String, String> = HashMap::new();
    let mut imported_git: Option<Value> = None;

    let apply_res: Result<Value, V3Response> = (|| {
        if let Some(att_arr) = pkg.header.get("attachments").and_then(Value::as_array) {
            if att_arr.len() > MAX_ATTACHMENTS {
                return Err(V3Response::error(
                    400,
                    "thread_transfer_invalid_package",
                    "Too many attachments in transfer package.",
                ));
            }
            for entry in att_arr {
                let part_name = entry.get("part").and_then(Value::as_str).unwrap_or("");
                let file_name = entry
                    .get("fileName")
                    .and_then(Value::as_str)
                    .unwrap_or("attachment");
                let source_path = entry
                    .get("sourcePath")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let data = pkg
                    .read_part(part_name, MAX_ATTACHMENT_BYTES)
                    .map_err(|e| V3Response::error(400, "thread_transfer_invalid_package", &e))?;
                let saved = save_transferred_attachment(base_dir, thread_id, file_name, &data)
                    .map_err(|e| V3Response::error(500, "transfer_failed", &e))?;
                moved_paths.insert(source_path.to_owned(), saved.to_string_lossy().into_owned());
                saved_attachments.push(saved);
            }
        }

        if let Some(git_obj) = pkg.header.get("git").and_then(Value::as_object) {
            let has_bundle = git_obj.get("bundle").and_then(Value::as_bool) == Some(true);
            let mut state_map = git_obj.clone();
            state_map.remove("bundle");
            let mut import_payload = Map::new();
            import_payload.insert("projectLocation".to_owned(), project_location.clone());
            import_payload.insert("transferId".to_owned(), json!(transfer_id));
            import_payload.insert("git".to_owned(), Value::Object(state_map));
            if has_bundle {
                let bundle_path = staged.dir.join("repo.bundle");
                let _ = fs::remove_file(&bundle_path);
                pkg.copy_part_to_file("bundle", &bundle_path)
                    .map_err(|e| V3Response::error(400, "thread_transfer_invalid_package", &e))?;
                import_payload.insert(
                    "bundlePath".to_owned(),
                    json!(bundle_path.to_string_lossy()),
                );
            }
            let git_res =
                ctx.call_supervisor("threadTransferImportGit", Value::Object(import_payload))?;
            imported_git = Some(git_res);
        }

        let empty_obj = json!({});
        let header_thread = pkg.header.get("thread").unwrap_or(&empty_obj);
        let req_agent = body.get("agent").and_then(Value::as_object);
        let source_agent_kind = header_thread
            .get("agentKind")
            .and_then(Value::as_str)
            .unwrap_or("claude");
        let agent_kind = req_agent
            .and_then(|a| a.get("kind").and_then(Value::as_str))
            .unwrap_or(source_agent_kind);
        let agent_changed = agent_kind != source_agent_kind;
        let raw_cfg = req_agent
            .and_then(|a| a.get("config"))
            .or_else(|| header_thread.get("config"))
            .unwrap_or(&empty_obj);
        let now_iso = iso_now();

        let mut thread_obj = Map::new();
        thread_obj.insert("id".to_owned(), json!(thread_id));
        thread_obj.insert("projectId".to_owned(), json!(project_id));
        thread_obj.insert(
            "title".to_owned(),
            json!(
                header_thread
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("Transferred Thread")
            ),
        );
        thread_obj.insert("agentKind".to_owned(), json!(agent_kind));
        thread_obj.insert("config".to_owned(), transferable_thread_config(raw_cfg));
        thread_obj.insert("status".to_owned(), json!("inactive"));
        thread_obj.insert("attention".to_owned(), json!("none"));
        thread_obj.insert("canResumeWithConfig".to_owned(), json!(true));
        thread_obj.insert("archived".to_owned(), json!(false));
        thread_obj.insert("done".to_owned(), json!(false));
        thread_obj.insert(
            "starred".to_owned(),
            json!(
                header_thread
                    .get("starred")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            ),
        );
        thread_obj.insert("presentationMode".to_owned(), json!("gui"));
        thread_obj.insert("threadStatusSource".to_owned(), json!("server"));
        if let Some(ref g) = imported_git {
            if let Some(wp) = g.get("worktreePath").and_then(Value::as_str) {
                thread_obj.insert("worktreePath".to_owned(), json!(wp));
            }
            if let Some(br) = g.get("branch").and_then(Value::as_str) {
                thread_obj.insert("worktreeBranch".to_owned(), json!(br));
            }
        }
        let mut transfer_meta = Map::new();
        transfer_meta.insert("version".to_owned(), json!(1));
        transfer_meta.insert("sha256".to_owned(), json!(expected_sha));
        transfer_meta.insert("byteLength".to_owned(), json!(expected_len));
        transfer_meta.insert("transferId".to_owned(), json!(transfer_id));
        transfer_meta.insert(
            "sourceHostLabel".to_owned(),
            json!(
                pkg.header
                    .pointer("/source/hostLabel")
                    .and_then(Value::as_str)
                    .unwrap_or("Remote")
            ),
        );
        transfer_meta.insert(
            "sourceHostId".to_owned(),
            json!(
                pkg.header
                    .pointer("/source/hostId")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
            ),
        );
        if let Some(wd) = header_thread.get("workingDirectory").cloned() {
            transfer_meta.insert("sourceWorkingDirectory".to_owned(), wd);
        }
        transfer_meta.insert("targetHostLabel".to_owned(), json!(ctx.host_label));
        if agent_changed {
            transfer_meta.insert("fromAgentKind".to_owned(), json!(source_agent_kind));
        }
        transfer_meta.insert("transferredAt".to_owned(), json!(now_iso));
        let turns = pkg
            .header
            .pointer("/transcript/turns")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let through_item_id = pkg
            .header
            .pointer("/transcript/throughItemId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        thread_obj.insert(
            "forkedFrom".to_owned(),
            json!({
                "version": 1,
                "threadId": header_thread.get("id").and_then(Value::as_str).unwrap_or(thread_id),
                "title": header_thread.get("title").and_then(Value::as_str).unwrap_or("Thread"),
                "throughItemId": through_item_id,
                "inheritedTurnCount": turns.len().max(1),
                "contextStrategy": "transcript",
                "transfer": Value::Object(transfer_meta),
            }),
        );
        thread_obj.insert(
            "createdAt".to_owned(),
            json!(
                header_thread
                    .get("createdAt")
                    .and_then(Value::as_str)
                    .unwrap_or(&now_iso)
            ),
        );
        thread_obj.insert("updatedAt".to_owned(), json!(now_iso));

        let thread_value = Value::Object(thread_obj);
        let thread_file = staged.dir.join("import-thread.json");
        let import_doc = json!({
            "thread": thread_value,
            "turns": turns,
            "sortOrder": -(now_ms() as i64),
            "attachmentPaths": moved_paths,
        });
        fs::write(&thread_file, import_doc.to_string())
            .map_err(|e| V3Response::error(500, "transfer_failed", &e.to_string()))?;

        let db_path = base_dir.join("state.sqlite");
        let mut sink = std::io::sink();
        let import_res = import_transfer(
            &staged.package_path,
            ImportMode::Database {
                database: &db_path,
                thread_file: &thread_file,
            },
            &mut sink,
        );
        let _ = fs::remove_file(&thread_file);
        if let Err(err) = import_res {
            let status = match err.code {
                "invalid-package" => 400,
                "thread-exists" | "project-missing" => 409,
                _ => 422,
            };
            return Err(V3Response::error(status, err.code, &err.message));
        }

        let mut out = Map::new();
        out.insert("kind".to_owned(), json!("commit"));
        out.insert("thread".to_owned(), thread_value);
        let mut branch_renamed = false;
        if let Some(ref g) = imported_git {
            if let Some(wp) = g.get("worktreePath").and_then(Value::as_str) {
                out.insert("worktreePath".to_owned(), json!(wp));
            }
            if let Some(br) = g.get("branch").and_then(Value::as_str) {
                out.insert("branch".to_owned(), json!(br));
            }
            branch_renamed = g
                .get("branchRenamed")
                .and_then(Value::as_bool)
                .unwrap_or(false);
        }
        out.insert("branchRenamed".to_owned(), json!(branch_renamed));
        out.insert("replayed".to_owned(), json!(false));
        Ok(Value::Object(out))
    })();

    match apply_res {
        Ok(result) => {
            let mut mgr = mgr_arc.lock().unwrap_or_else(|p| p.into_inner());
            mgr.committed.insert(
                transfer_id.to_owned(),
                CommitReceipt {
                    thread_id: thread_id.to_owned(),
                    project_id: project_id.to_owned(),
                    sha256: expected_sha.clone(),
                    byte_length: expected_len,
                    result: result.clone(),
                    expires_at_ms: now_ms() + COMMIT_RECEIPT_TTL_MS,
                },
            );
            mgr.imports.remove(transfer_id);
            let _ = fs::remove_dir_all(&staged.dir);
            ctx.events.publish(json!({
                "type": "remote-threads-changed",
                "kind": "remote-threads-changed",
                "threadIds": [thread_id],
            }));
            V3Response::json(200, result)
        }
        Err(err_resp) => {
            if let Some(ref g) = imported_git
                && let Some(wp) = g.get("worktreePath").and_then(Value::as_str)
            {
                let mut rm_payload = json!({
                    "projectLocation": project_location,
                    "path": wp,
                    "force": true,
                    "deleteBranch": g.get("branchCreated").and_then(Value::as_bool).unwrap_or(false),
                });
                if g.get("branchCreated").and_then(Value::as_bool) == Some(true)
                    && let Some(br) = g.get("branch").and_then(Value::as_str)
                {
                    rm_payload["expectedBranch"] = json!(br);
                }
                let _ = ctx.call_supervisor("gitRemoveWorktree", rm_payload);
            }
            for p in &saved_attachments {
                let _ = fs::remove_file(p);
            }
            err_resp
        }
    }
}

fn cmd_abort(ctx: &V3DispatchContext<'_>, body: &Value) -> V3Response {
    if let Some(base_dir) = ctx.base_dir
        && let Some(transfer_id) = body.get("transferId").and_then(Value::as_str)
    {
        let mgr_arc = manager_for(base_dir);
        let mut mgr = mgr_arc.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(staged) = mgr.imports.remove(transfer_id) {
            let _ = fs::remove_dir_all(&staged.dir);
        }
    }
    V3Response::json(200, json!({ "kind": "abort", "ok": true }))
}

fn cmd_release(ctx: &V3DispatchContext<'_>, body: &Value) -> V3Response {
    if let Some(base_dir) = ctx.base_dir
        && let Some(transfer_id) = body.get("transferId").and_then(Value::as_str)
    {
        let mgr_arc = manager_for(base_dir);
        let mut mgr = mgr_arc.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(staged) = mgr.exports.remove(transfer_id) {
            let _ = fs::remove_dir_all(&staged.dir);
        }
    }
    V3Response::json(200, json!({ "kind": "release", "ok": true }))
}

fn require_source(
    db: &crate::db::EmbeddedDb,
    thread_id: &str,
) -> Result<(Value, Value), V3Response> {
    let val = db
        .execute_op("read_transfer_source", &json!({ "id": thread_id }))
        .map_err(|e| V3Response::error(404, &e.code, &e.message))?;
    let Some(thread) = val.get("thread").filter(|v| !v.is_null()).cloned() else {
        return Err(V3Response::error(
            404,
            "thread_not_found",
            "Thread not found.",
        ));
    };
    let pid = thread
        .get("projectId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let project = find_project(db, pid)
        .ok_or_else(|| V3Response::error(404, "project_not_found", "Project not found."))?;
    Ok((thread, project))
}

fn find_project(db: &crate::db::EmbeddedDb, project_id: &str) -> Option<Value> {
    let Value::Array(projects) = db.projects().ok()? else {
        return None;
    };
    projects
        .into_iter()
        .find(|p| p.get("id").and_then(Value::as_str) == Some(project_id))
}

fn thread_location(thread: &Value, project: &Value) -> Value {
    let mut loc = project
        .get("location")
        .cloned()
        .unwrap_or_else(|| json!({}));
    if let Some(wp) = thread.get("worktreePath").and_then(Value::as_str)
        && let Some(obj) = loc.as_object_mut()
    {
        if obj.get("kind").and_then(Value::as_str) == Some("wsl") {
            obj.insert("linuxPath".to_owned(), json!(wp));
        } else {
            obj.insert("path".to_owned(), json!(wp));
        }
    }
    loc
}

fn can_transfer_status(status: &str) -> bool {
    matches!(status, "inactive" | "idle" | "finished" | "error")
}

fn transferable_thread_config(cfg: &Value) -> Value {
    let Some(obj) = cfg.as_object() else {
        return json!({});
    };
    let mut out = obj.clone();
    out.remove("executionEnvironment");
    out.remove("importedFrom");
    out.remove("selectionBinding");
    Value::Object(out)
}

fn collect_owned_attachments(
    candidates: &[String],
    attachments_dir: &Path,
) -> Result<Vec<(String, String, PathBuf)>, &'static str> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let real_root = fs::canonicalize(attachments_dir);
    for raw in candidates {
        if !seen.insert(raw) {
            continue;
        }
        let path = Path::new(raw);
        let owned = path.starts_with(attachments_dir);
        let (Ok(real_root), Ok(real_file)) = (&real_root, fs::canonicalize(path)) else {
            if owned {
                return Err("An owned attachment could not be resolved.");
            }
            continue;
        };
        if !real_file.starts_with(real_root) {
            if owned {
                return Err("An owned attachment resolves outside the attachment directory.");
            }
            continue;
        }
        let meta =
            fs::metadata(&real_file).map_err(|_| "An owned attachment could not be read.")?;
        if !meta.is_file() || meta.len() > MAX_ATTACHMENT_BYTES || out.len() >= MAX_ATTACHMENTS {
            return Err("An owned attachment cannot be included within the transfer limits.");
        }

        let fname = real_file
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("attachment")
            .chars()
            .take(255)
            .collect();
        out.push((raw.clone(), fname, real_file));
    }
    Ok(out)
}

fn save_transferred_attachment(
    base_dir: &Path,
    thread_id: &str,
    file_name: &str,
    data: &[u8],
) -> Result<PathBuf, String> {
    let safe_thread: String = thread_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let safe_name: String = Path::new(file_name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("attachment")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .take(120)
        .collect();
    let dir = base_dir.join("attachments").join(safe_thread);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dest = dir.join(format!("{}-{safe_name}", Uuid::new_v4()));
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&dest)
        .map_err(|e| e.to_string())?;
    if let Err(error) = f.write_all(data).and_then(|_| f.flush()) {
        drop(f);
        let _ = fs::remove_file(&dest);
        return Err(error.to_string());
    }
    Ok(dest)
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis())
}

fn iso_now() -> String {
    let secs = (now_ms() / 1000) as i64;
    let millis = now_ms() % 1000;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3_600;
    let min = (rem % 3_600) / 60;
    let sec = rem % 60;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::auth::{AuthStore, PAIRING_TTL_MS, PairingOptions};
    use crate::db::EmbeddedDb;
    use crate::events::EventBus;
    use crate::http_v3::dispatch_v3_api;
    use flate2::Compression;
    use flate2::write::GzEncoder;

    #[test]
    fn operation_leases_bound_each_direction_and_serialize_commits() {
        let temp = tempfile::tempdir().expect("tempdir");
        let base = temp.path();
        let mut exports = Vec::new();
        for index in 0..MAX_ACTIVE_PER_DIRECTION {
            exports.push(
                acquire_operation(
                    base,
                    Direction::Export,
                    &format!("export-{index}"),
                    true,
                    None,
                )
                .expect("export lease"),
            );
        }
        assert!(
            matches!(acquire_operation(base, Direction::Export, "extra", true, None), Err(response) if response.status == 429)
        );
        let commit = acquire_operation(base, Direction::Import, "import-1", true, Some("thread-1"))
            .expect("commit lease");
        assert!(
            matches!(acquire_operation(base, Direction::Import, "import-1", false, None), Err(response) if response.status == 409)
        );
        assert!(
            matches!(acquire_operation(base, Direction::Import, "import-2", false, Some("thread-1")), Err(response) if response.status == 409)
        );
        let other = acquire_operation(base, Direction::Import, "import-2", true, Some("thread-2"))
            .expect("other lease");
        drop(commit);
        assert!(
            acquire_operation(base, Direction::Import, "import-1", false, Some("thread-1")).is_ok()
        );
        drop(other);
        drop(exports);
        assert!(acquire_operation(base, Direction::Export, "extra", true, None).is_ok());
    }

    fn make_gzip_items(items_json: &str) -> Vec<u8> {
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(items_json.as_bytes()).expect("gz");
        enc.finish().expect("finish")
    }

    fn make_header(thread_id: &str, attachments: Value, git: Value) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("createdAt".to_owned(), json!("2026-01-01T00:00:00.000Z"));
        m.insert(
            "source".to_owned(),
            json!({ "hostId": "src-host", "hostLabel": "Source" }),
        );
        m.insert(
            "thread".to_owned(),
            json!({
                "id": thread_id,
                "title": "Transfer Thread",
                "agentKind": "claude",
                "config": {},
                "presentationMode": "gui",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "starred": false,
            }),
        );
        m.insert(
            "transcript".to_owned(),
            json!({
                "throughItemId": "item-1",
                "turns": [],
            }),
        );
        m.insert("git".to_owned(), git);
        m.insert("attachments".to_owned(), attachments);
        m
    }

    fn auth_headers(auth: &AuthStore) -> Vec<(String, String)> {
        let (pairing, _, _) = auth
            .mint_pairing_with_options(
                PairingOptions {
                    scopes: vec!["session:operate".to_owned()],
                    label: None,
                    ttl_ms: PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .expect("mint");
        let tok = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange")["accessToken"]
            .as_str()
            .expect("token")
            .to_owned();
        vec![
            ("authorization".to_owned(), format!("Bearer {tok}")),
            (
                crate::http_v3::REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ]
    }

    #[test]
    fn pctxfr01_roundtrip_and_tamper_rejection() {
        let dir = tempfile::tempdir().expect("tempdir");
        let pkg_path = dir.path().join("test.pkg");
        let gz = make_gzip_items(
            r#"[{"id":"item-1","type":"user_message","state":"completed","payload":{"content":[{"kind":"text","text":"hello"}]},"streams":{}}]"#,
        );
        let hdr = make_header("t-src", json!([]), Value::Null);
        let written = write_thread_transfer_package(
            &pkg_path,
            hdr,
            &[PackagePartInput {
                name: "items",
                source: PackagePartSource::Bytes(&gz),
            }],
        )
        .expect("write pkg");

        let opened = open_thread_transfer_package(&pkg_path).expect("open pkg");
        let read_gz = opened.read_part("items", 1024 * 1024).expect("read part");
        assert_eq!(read_gz, gz);
        assert_eq!(sha256_file(&pkg_path).expect("sha"), written.sha256);

        // Corrupt the last byte in the part payload -> read_part must fail SHA check.
        let mut bytes = fs::read(&pkg_path).expect("read raw");
        let last = bytes.len() - 1;
        bytes[last] ^= 0xff;
        fs::write(&pkg_path, &bytes).expect("write tampered");
        let tampered = open_thread_transfer_package(&pkg_path).expect("header still valid");
        let err = tampered
            .read_part("items", 1024 * 1024)
            .expect_err("corrupt part must fail");
        assert!(err.contains("corrupt"), "err: {err}");
    }

    #[test]
    fn export_refuses_missing_owned_attachments_and_ignores_external_paths() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("attachments");
        fs::create_dir(&root).unwrap();
        let missing = root.join("missing").to_string_lossy().into_owned();
        assert!(collect_owned_attachments(&[missing], &root).is_err());
        assert!(
            collect_owned_attachments(&["unrelated".to_owned()], &root)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn chunked_upload_whole_package_sha_commit_idempotent_replay_and_rollback() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let events = Arc::new(EventBus::new());
        let headers = auth_headers(&auth);

        let proj_dir = dir.path().join("proj-a");
        fs::create_dir_all(&proj_dir).expect("mkdir proj");
        db.upsert_project(
            &json!({
                "id": "proj-1",
                "name": "Proj A",
                "location": { "kind": "posix", "path": proj_dir.to_string_lossy() },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &events,
        )
        .expect("upsert project");

        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "TargetHost",
            host_mode: "desktop",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            db: Some(&db),
            auth: Some(&auth),
            events: &events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
            base_dir: Some(dir.path()),
            durable: None,
            uploads: None,
            local_images: None,
            image_store: None,
            child_media: None,
            uptime_ms: 0,
            requests_total: 0,
            ws_active: 0,
            helpers: None,
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            forwards: None,
            environments: None,
            computer_use: None,
        };

        let items_gz = make_gzip_items(
            r#"[{"id":"item-1","type":"user_message","state":"completed","payload":{"content":[{"kind":"text","text":"moved msg"},{"kind":"file","path":"/old/att.txt","name":"att.txt"}]},"streams":{}}]"#,
        );
        let pkg_file = dir.path().join("built.pkg");
        let att_data = b"attachment-payload";
        let written = write_thread_transfer_package(
            &pkg_file,
            make_header(
                "src-thread-1",
                json!([{
                    "part": "attachment-0",
                    "fileName": "att.txt",
                    "sourcePath": "/old/att.txt"
                }]),
                Value::Null,
            ),
            &[
                PackagePartInput {
                    name: "items",
                    source: PackagePartSource::Bytes(&items_gz),
                },
                PackagePartInput {
                    name: "attachment-0",
                    source: PackagePartSource::Bytes(att_data),
                },
            ],
        )
        .expect("build pkg");
        let full_bytes = fs::read(&pkg_file).expect("read pkg");
        assert!(full_bytes.len() > 20);
        let mid = full_bytes.len() / 2;

        // Multi-chunk upload passing WHOLE-PACKAGE sha256 on each chunk (per contract).
        let transfer_id = "transfer-alpha-01";
        let path_c1 = format!("/api/thread-transfers/{transfer_id}/package");
        let oversized = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: &path_c1,
                query: &[
                    ("offset".into(), "0".into()),
                    ("total".into(), "1".into()),
                    ("sha256".into(), written.sha256.clone()),
                ],
                headers: &headers,
                body: &full_bytes[..mid],
            },
            &ctx,
        )
        .expect("oversized first chunk");
        assert_eq!(oversized.status, 409);
        assert!(
            manager_for(dir.path())
                .lock()
                .expect("lock")
                .imports
                .is_empty()
        );
        let r1 = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: &path_c1,
                query: &[
                    ("offset".to_owned(), "0".to_owned()),
                    ("total".to_owned(), written.byte_length.to_string()),
                    ("sha256".to_owned(), written.sha256.clone()),
                ],
                headers: &headers,
                body: &full_bytes[..mid],
            },
            &ctx,
        )
        .expect("chunk 1");
        assert_eq!(r1.status, 200);
        assert_eq!(
            serde_json::from_slice::<Value>(&r1.body).expect("json")["received"],
            mid as u64
        );

        let r2 = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: &format!("/api/thread-transfers/{transfer_id}/package"),
                query: &[
                    ("offset".to_owned(), mid.to_string()),
                    ("total".to_owned(), written.byte_length.to_string()),
                    ("sha256".to_owned(), written.sha256.clone()),
                ],
                headers: &headers,
                body: &full_bytes[mid..],
            },
            &ctx,
        )
        .expect("chunk 2");
        assert_eq!(r2.status, 200);
        assert_eq!(
            serde_json::from_slice::<Value>(&r2.body).expect("json")["received"],
            written.byte_length
        );

        let commit_body = serde_json::to_vec(&json!({
            "kind": "commit",
            "transferId": transfer_id,
            "threadId": "dest-thread-1",
            "projectId": "proj-1",
            "byteLength": written.byte_length,
            "sha256": written.sha256,
        }))
        .expect("commit body");
        let committed = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/thread-transfers/command",
                query: &[],
                headers: &headers,
                body: &commit_body,
            },
            &ctx,
        )
        .expect("commit");
        assert_eq!(
            committed.status,
            200,
            "commit body: {}",
            String::from_utf8_lossy(&committed.body)
        );
        let commit_json: Value = serde_json::from_slice(&committed.body).expect("json");
        assert_eq!(commit_json["kind"], "commit");
        assert_eq!(commit_json["replayed"], false);
        assert_eq!(commit_json["thread"]["id"], "dest-thread-1");
        assert!(db.thread_exists("dest-thread-1"));

        // Replay of same commit returns replayed: true cleanly.
        let replayed = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/thread-transfers/command",
                query: &[],
                headers: &headers,
                body: &commit_body,
            },
            &ctx,
        )
        .expect("replay");
        assert_eq!(replayed.status, 200);
        let replay_json: Value = serde_json::from_slice(&replayed.body).expect("json");
        assert_eq!(replay_json["replayed"], true);

        let mut mismatched: Value = serde_json::from_slice(&commit_body).expect("commit json");
        mismatched["sha256"] = json!("a".repeat(64));
        let mismatched = serde_json::to_vec(&mismatched).expect("mismatched commit");
        let rejected = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/thread-transfers/command",
                query: &[],
                headers: &headers,
                body: &mismatched,
            },
            &ctx,
        )
        .expect("mismatched replay");
        assert_eq!(rejected.status, 409);

        // Corrupt package sha on a second transfer aborts cleanly with 400 and abort cleans up.
        let bad_id = "transfer-badsha-02";
        let _ = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: &format!("/api/thread-transfers/{bad_id}/package"),
                query: &[
                    ("offset".to_owned(), "0".to_owned()),
                    ("total".to_owned(), full_bytes.len().to_string()),
                    ("sha256".to_owned(), "a".repeat(64)),
                ],
                headers: &headers,
                body: &full_bytes,
            },
            &ctx,
        )
        .expect("upload bad");
        let bad_commit = serde_json::to_vec(&json!({
            "kind": "commit",
            "transferId": bad_id,
            "threadId": "dest-thread-2",
            "projectId": "proj-1",
            "byteLength": full_bytes.len(),
            "sha256": "a".repeat(64),
        }))
        .expect("bad commit");
        let bad_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/thread-transfers/command",
                query: &[],
                headers: &headers,
                body: &bad_commit,
            },
            &ctx,
        )
        .expect("bad commit resp");
        assert_eq!(bad_resp.status, 400);
        assert!(!db.thread_exists("dest-thread-2"));

        let abort_body = serde_json::to_vec(&json!({
            "kind": "abort",
            "transferId": bad_id,
        }))
        .expect("abort");
        let abort_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/thread-transfers/command",
                query: &[],
                headers: &headers,
                body: &abort_body,
            },
            &ctx,
        )
        .expect("abort");
        assert_eq!(abort_resp.status, 200);

        // Now describe, plan, export, chunked read, and release dest-thread-1.
        let desc_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/thread-transfers/command",
                query: &[],
                headers: &headers,
                body: &serde_json::to_vec(
                    &json!({ "kind": "describe", "threadId": "dest-thread-1" }),
                )
                .unwrap(),
            },
            &ctx,
        )
        .expect("describe");
        assert_eq!(desc_resp.status, 200);
        assert_eq!(
            serde_json::from_slice::<Value>(&desc_resp.body).unwrap()["source"]["threadId"],
            "dest-thread-1"
        );

        let export_id = "transfer-export-03";
        let unavailable = cmd_export(
            &ctx,
            &json!({"transferId": export_id, "threadId": "dest-thread-1"}),
        );
        assert_eq!(unavailable.status, 503);
        let supervisor = crate::native_supervisor::NativeSupervisor::new_direct(
            dir.path().join("home"),
            Arc::clone(&db),
            Arc::clone(&events),
            Arc::new(
                crate::scrollback::TerminalScrollbackPersistence::with_defaults(Arc::clone(&db)),
            ),
            Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
        );
        let ctx = V3DispatchContext {
            native_supervisor: Some(&supervisor),
            ..ctx
        };
        let export_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/thread-transfers/command",
                query: &[],
                headers: &headers,
                body: &serde_json::to_vec(&json!({
                    "kind": "export",
                    "transferId": export_id,
                    "threadId": "dest-thread-1",
                    "haves": [],
                }))
                .unwrap(),
            },
            &ctx,
        )
        .expect("export");
        assert_eq!(
            export_resp.status,
            200,
            "export body: {}",
            String::from_utf8_lossy(&export_resp.body)
        );
        let export_json: Value = serde_json::from_slice(&export_resp.body).unwrap();
        let exported_len = export_json["byteLength"].as_u64().unwrap();
        assert!(exported_len > 12);

        let read_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/thread-transfers/command",
                query: &[],
                headers: &headers,
                body: &serde_json::to_vec(&json!({
                    "kind": "read",
                    "transferId": export_id,
                    "offset": 0,
                    "length": 8,
                }))
                .unwrap(),
            },
            &ctx,
        )
        .expect("read");
        assert_eq!(read_resp.status, 200);
        let read_json: Value = serde_json::from_slice(&read_resp.body).unwrap();
        assert_eq!(
            STANDARD
                .decode(read_json["data"].as_str().unwrap())
                .unwrap(),
            b"PCTXFR01"
        );

        let release_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/thread-transfers/command",
                query: &[],
                headers: &headers,
                body: &serde_json::to_vec(&json!({ "kind": "release", "transferId": export_id }))
                    .unwrap(),
            },
            &ctx,
        )
        .expect("release");
        assert_eq!(release_resp.status, 200);
    }
}
