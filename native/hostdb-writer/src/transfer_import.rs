//! Streaming thread-transfer package (`PCTXFR01`) import (B2, Phase 2).
//!
//! The TypeScript host imports a transfer by gunzipping the whole transcript
//! into memory, decoding it to a string, `JSON.parse`-ing it, and building a
//! zod copy: about 6.8 times the JSON size at the peak. This module reads the
//! same package straight from disk with streaming I/O and writes the imported
//! thread row, runtime items, completed turns, and fork context into SQLite
//! inside one transaction, so peak memory stays near the decompression buffer
//! instead of the whole transcript.
//!
//! `--import-transfer` also has a parse-only mode that emits the validated
//! items as NDJSON for callers that want to stage them elsewhere.
//!
//! Package layout (see `src/host/threads/transfer/packageFormat.ts`):
//!
//! ```text
//! "PCTXFR01" | u32 BE header length | header JSON | parts in header order
//! ```
//!
//! Every part is verified against its header SHA-256 while it is read, and the
//! part layout must end exactly at the end of the file.

mod triggers;

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use triggers::has_standard_import_triggers;

use flate2::bufread::MultiGzDecoder;
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::js_json::{json_string, write_json};
use crate::migrations::{LATEST_SCHEMA_VERSION, configure_connection, read_stored_schema_version};
use crate::writer::cluster2::{externalize_payload, sync_item_refs, write_item_streams};
use crate::writer::{Cached, OpError, ThreadUpsertOptions, run_thread_upsert, sql_failed};

const BUFFER_BYTES: usize = 64 * 1024;
const MAGIC: &[u8; 8] = b"PCTXFR01";
const PREFIX_BYTES: u64 = 12;
const FORMAT_VERSION: u64 = 1;

/// Caps mirrored from `threadTransferService.ts` and `packageFormat.ts`.
#[derive(Clone, Copy, Debug)]
pub struct ImportLimits {
    pub max_header_bytes: u64,
    pub max_items: u64,
    pub max_json_bytes: u64,
    pub max_item_bytes: usize,
}

impl Default for ImportLimits {
    fn default() -> Self {
        Self {
            max_header_bytes: 4 * 1024 * 1024,
            max_items: 200_000,
            max_json_bytes: 256 * 1024 * 1024,
            max_item_bytes: 64 * 1024 * 1024,
        }
    }
}

/// A failed import. `code` is the stable token printed as `error[<code>]:`.
#[derive(Debug)]
pub struct ImportError {
    pub code: &'static str,
    pub message: String,
}

impl ImportError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// A package the TypeScript host would refuse with its 400 response.
    fn invalid(message: impl Into<String>) -> Self {
        Self::new(
            "invalid-package",
            format!("Invalid thread transfer package: {}", message.into()),
        )
    }

    fn database(message: impl Into<String>) -> Self {
        Self::new("database-failed", message)
    }

    fn bad_request(message: impl Into<String>) -> Self {
        Self::new("bad-request", message)
    }
}

fn op_error(error: OpError) -> ImportError {
    ImportError::database(error.message)
}

fn io_invalid(error: io::Error) -> ImportError {
    ImportError::invalid(error.to_string())
}

/// What an import read and wrote; printed as one JSON line on stdout.
#[derive(Debug)]
pub struct ImportSummary {
    pub item_count: u64,
    pub decompressed_bytes: u64,
    pub through_item_id: String,
    pub peak_rss_bytes: u64,
    pub items_out_bytes: Option<u64>,
}

impl ImportSummary {
    pub fn to_json(&self) -> Value {
        let mut map = Map::new();
        map.insert("itemCount".to_string(), Value::from(self.item_count));
        map.insert(
            "decompressedBytes".to_string(),
            Value::from(self.decompressed_bytes),
        );
        map.insert(
            "throughItemId".to_string(),
            Value::String(self.through_item_id.clone()),
        );
        map.insert("peakRssBytes".to_string(), Value::from(self.peak_rss_bytes));
        if let Some(bytes) = self.items_out_bytes {
            map.insert("itemsOutBytes".to_string(), Value::from(bytes));
        }
        Value::Object(map)
    }
}

pub enum ImportMode<'a> {
    /// Validate only; optionally write one validated item per NDJSON line.
    ParseOnly { items_out: Option<&'a Path> },
    /// Write the thread and its transcript into the database in one transaction.
    Database {
        database: &'a Path,
        thread_file: &'a Path,
    },
}

#[cfg(target_os = "linux")]
fn parse_proc_status_vm_hwm_bytes(contents: &str) -> Option<u64> {
    for line in contents.lines() {
        let Some(rest) = line.strip_prefix("VmHWM:") else {
            continue;
        };
        let kib = rest.split_whitespace().next()?.parse::<u64>().ok()?;
        return kib.checked_mul(1024);
    }
    None
}

/// Peak resident set size of this process, in bytes (0 where unavailable).
pub fn peak_rss_bytes() -> u64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(status) = std::fs::read_to_string("/proc/self/status")
            && let Some(bytes) = parse_proc_status_vm_hwm_bytes(&status)
            && bytes > 0
        {
            return bytes;
        }
    }
    #[cfg(unix)]
    {
        let mut usage = std::mem::MaybeUninit::<libc::rusage>::uninit();
        // SAFETY: getrusage initializes the struct on success; a failure leaves
        // it untouched and is reported as "unavailable" without reading it.
        let status = unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) };
        if status != 0 {
            return 0;
        }
        // SAFETY: getrusage returned success, so the struct is initialized.
        let usage = unsafe { usage.assume_init() };
        let peak = usage.ru_maxrss.max(0) as u64;
        // macOS reports bytes; Linux and the BSDs report KiB.
        if cfg!(target_os = "macos") {
            peak
        } else {
            peak * 1024
        }
    }
    #[cfg(not(unix))]
    {
        0
    }
}

pub fn import_transfer(
    package_path: &Path,
    mode: ImportMode<'_>,
    out: &mut dyn Write,
) -> Result<ImportSummary, ImportError> {
    import_transfer_with_limits(package_path, mode, out, ImportLimits::default())
}

pub(crate) fn import_transfer_with_limits(
    package_path: &Path,
    mode: ImportMode<'_>,
    out: &mut dyn Write,
    limits: ImportLimits,
) -> Result<ImportSummary, ImportError> {
    let package = open_package(package_path, limits)?;
    let items_part = package
        .parts
        .iter()
        .find(|part| part.name == "items")
        .ok_or_else(|| ImportError::invalid("missing part items"))?;
    let through_item_id = package
        .header
        .get("transcript")
        .and_then(|transcript| transcript.get("throughItemId"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| ImportError::invalid("unreadable header"))?
        .to_string();

    match mode {
        ImportMode::ParseOnly { items_out } => {
            let mut ndjson = match items_out {
                Some(path) => Some(buffered_output(File::create(path).map_err(io_invalid)?)),
                None => None,
            };
            let stream = stream_items(&package, items_part, &through_item_id, limits, |item| {
                if let Some(writer) = ndjson.as_mut() {
                    write_json(&mut *writer, &item)
                        .and_then(|()| writer.write_all(b"\n"))
                        .map_err(io_invalid)?;
                }
                Ok(())
            })?;
            let items_out_bytes = if let Some(mut writer) = ndjson {
                writer.flush().map_err(io_invalid)?;
                Some(writer.get_ref().bytes)
            } else {
                None
            };
            let summary = ImportSummary {
                item_count: stream.item_count,
                decompressed_bytes: stream.decompressed_bytes,
                through_item_id,
                peak_rss_bytes: peak_rss_bytes(),
                items_out_bytes,
            };
            write_summary(out, &summary)?;
            Ok(summary)
        }
        ImportMode::Database {
            database,
            thread_file,
        } => {
            let request = read_thread_request(thread_file)?;
            let mut connection = Connection::open(database)
                .map_err(|error| ImportError::database(format!("cannot open database: {error}")))?;
            configure_connection(&connection, true).map_err(ImportError::database)?;
            let schema_version = read_stored_schema_version(&connection);
            if schema_version != LATEST_SCHEMA_VERSION {
                return Err(ImportError::database(format!(
                    "database schema {schema_version} is not the supported schema {LATEST_SCHEMA_VERSION}"
                )));
            }
            let summary = write_database_import(
                &mut connection,
                &package,
                items_part,
                &request,
                &through_item_id,
                thread_file,
                limits,
            )?;
            let summary = ImportSummary {
                through_item_id,
                peak_rss_bytes: peak_rss_bytes(),
                ..summary
            };
            write_summary(out, &summary)?;
            Ok(summary)
        }
    }
}

fn write_summary(out: &mut dyn Write, summary: &ImportSummary) -> Result<(), ImportError> {
    let line = json_string(&summary.to_json());
    writeln!(out, "{line}").map_err(io_invalid)?;
    out.flush().map_err(io_invalid)
}

// ---------------------------------------------------------------------------
// Package header
// ---------------------------------------------------------------------------

struct PackagePart {
    name: String,
    offset: u64,
    length: u64,
    sha256: String,
}

struct Package {
    path: PathBuf,
    header: Value,
    parts: Vec<PackagePart>,
}

fn valid_part_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    let first_ok = bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit();
    first_ok
        && bytes.iter().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'.' || *byte == b'-'
        })
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn open_package(path: &Path, limits: ImportLimits) -> Result<Package, ImportError> {
    let mut file = File::open(path)
        .map_err(|error| ImportError::invalid(format!("cannot open package: {error}")))?;
    let size = file
        .metadata()
        .map_err(|error| ImportError::invalid(format!("cannot stat package: {error}")))?
        .len();
    if size < PREFIX_BYTES {
        return Err(ImportError::invalid("unknown format"));
    }
    let mut prefix = [0u8; 12];
    file.read_exact(&mut prefix).map_err(io_invalid)?;
    if &prefix[..8] != MAGIC {
        return Err(ImportError::invalid("unknown format"));
    }
    let header_length = u64::from(u32::from_be_bytes([
        prefix[8], prefix[9], prefix[10], prefix[11],
    ]));
    if header_length > limits.max_header_bytes || PREFIX_BYTES + header_length > size {
        return Err(ImportError::invalid("header out of bounds"));
    }
    let mut header_bytes = vec![0u8; header_length as usize];
    file.read_exact(&mut header_bytes).map_err(io_invalid)?;
    let header: Value = serde_json::from_slice(&header_bytes)
        .map_err(|_| ImportError::invalid("unreadable header"))?;
    if header.get("formatVersion").and_then(Value::as_u64) != Some(FORMAT_VERSION) {
        return Err(ImportError::invalid("unreadable header"));
    }
    let parts_value = header
        .get("parts")
        .and_then(Value::as_array)
        .ok_or_else(|| ImportError::invalid("unreadable header"))?;
    if parts_value.len() > 256 {
        return Err(ImportError::invalid("unreadable header"));
    }
    let mut offset = PREFIX_BYTES + header_length;
    let mut names = HashSet::new();
    let mut parts = Vec::with_capacity(parts_value.len());
    for part in parts_value {
        let map = part
            .as_object()
            .ok_or_else(|| ImportError::invalid("unreadable header"))?;
        let name = map
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| valid_part_name(name))
            .ok_or_else(|| ImportError::invalid("unreadable header"))?;
        if !names.insert(name.to_string()) {
            return Err(ImportError::invalid("duplicate part"));
        }
        let length = map
            .get("length")
            .and_then(Value::as_u64)
            .ok_or_else(|| ImportError::invalid("unreadable header"))?;
        let sha256 = map
            .get("sha256")
            .and_then(Value::as_str)
            .filter(|sha| is_sha256_hex(sha))
            .ok_or_else(|| ImportError::invalid("unreadable header"))?;
        let end = offset
            .checked_add(length)
            .filter(|end| *end <= size)
            .ok_or_else(|| ImportError::invalid("layout does not match the file"))?;
        parts.push(PackagePart {
            name: name.to_string(),
            offset,
            length,
            sha256: sha256.to_string(),
        });
        offset = end;
    }
    if offset != size {
        return Err(ImportError::invalid("layout does not match the file"));
    }
    Ok(Package {
        path: path.to_path_buf(),
        header,
        parts,
    })
}

// ---------------------------------------------------------------------------
// Streaming reads
// ---------------------------------------------------------------------------

/// Hashes every byte pulled from the wrapped reader (the part's raw bytes).
struct HashingReader<R> {
    inner: R,
    hash: Sha256,
}

impl<R: Read> Read for HashingReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = self.inner.read(buffer)?;
        if count > 0 {
            self.hash.update(&buffer[..count]);
        }
        Ok(count)
    }
}

/// Refuses a decompressed stream larger than the transcript cap.
struct CappedReader<'a> {
    inner: &'a mut dyn Read,
    seen: u64,
    limit: u64,
}

impl<'a> CappedReader<'a> {
    fn new(inner: &'a mut dyn Read, limit: u64) -> Self {
        Self {
            inner,
            seen: 0,
            limit,
        }
    }

    fn seen(&self) -> u64 {
        self.seen
    }
}

impl Read for CappedReader<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.seen > self.limit {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "decompressed transcript exceeds the byte cap",
            ));
        }
        let count = self.inner.read(buffer)?;
        self.seen += count as u64;
        if self.seen > self.limit {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "decompressed transcript exceeds the byte cap",
            ));
        }
        Ok(count)
    }
}

#[derive(Clone, Copy, PartialEq)]
enum ScanState {
    Start,
    BeforeValue,
    AfterComma,
    AfterValue,
    Done,
}

/// Pulls the elements of a top-level JSON array one at a time, keeping only the
/// current element in memory.
struct ItemScanner<'a> {
    reader: &'a mut dyn Read,
    buffer: Vec<u8>,
    position: usize,
    filled: usize,
    state: ScanState,
    max_item_bytes: usize,
}

impl<'a> ItemScanner<'a> {
    fn new(reader: &'a mut dyn Read, max_item_bytes: usize) -> Self {
        Self {
            reader,
            buffer: vec![0u8; BUFFER_BYTES],
            position: 0,
            filled: 0,
            state: ScanState::Start,
            max_item_bytes,
        }
    }

    fn refill(&mut self) -> io::Result<bool> {
        self.filled = self.reader.read(&mut self.buffer)?;
        self.position = 0;
        Ok(self.filled > 0)
    }

    #[inline]
    fn next_byte(&mut self) -> io::Result<Option<u8>> {
        if self.position >= self.filled && !self.refill()? {
            return Ok(None);
        }
        let byte = self.buffer[self.position];
        self.position += 1;
        Ok(Some(byte))
    }

    fn next_non_whitespace(&mut self) -> io::Result<Option<u8>> {
        loop {
            if self.position == self.filled && !self.refill()? {
                return Ok(None);
            }
            let remaining = &self.buffer[self.position..self.filled];
            if let Some(offset) = remaining
                .iter()
                .position(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\r'))
            {
                self.position += offset + 1;
                return Ok(Some(remaining[offset]));
            }
            self.position = self.filled;
        }
    }

    /// The next array element's raw bytes, or `None` once the array ended.
    fn next_value(&mut self, out: &mut Vec<u8>) -> io::Result<Option<()>> {
        loop {
            match self.state {
                ScanState::Start => match self.next_non_whitespace()? {
                    Some(b'[') => self.state = ScanState::BeforeValue,
                    Some(_) => {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "expected a JSON array",
                        ));
                    }
                    None => {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "unexpected end of transcript",
                        ));
                    }
                },
                ScanState::BeforeValue | ScanState::AfterComma => {
                    match self.next_non_whitespace()? {
                        Some(b']') if self.state == ScanState::BeforeValue => {
                            self.state = ScanState::Done;
                        }
                        Some(first) => {
                            self.state = ScanState::AfterValue;
                            self.scan_value(first, out)?;
                            return Ok(Some(()));
                        }
                        None => {
                            return Err(io::Error::new(
                                io::ErrorKind::InvalidData,
                                "unexpected end of transcript",
                            ));
                        }
                    }
                }
                ScanState::AfterValue => match self.next_non_whitespace()? {
                    Some(b',') => self.state = ScanState::AfterComma,
                    Some(b']') => {
                        self.state = ScanState::Done;
                    }
                    Some(_) => {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "expected a comma or the end of the transcript array",
                        ));
                    }
                    None => {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "unexpected end of transcript",
                        ));
                    }
                },
                ScanState::Done => match self.next_non_whitespace()? {
                    Some(_) => {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "unexpected bytes after the transcript array",
                        ));
                    }
                    None => return Ok(None),
                },
            }
        }
    }

    fn scan_value(&mut self, first: u8, out: &mut Vec<u8>) -> io::Result<()> {
        out.clear();
        if first != b'{' {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "a transcript item must be a JSON object",
            ));
        }
        out.push(first);
        let mut depth = 1i32;
        let mut in_string = false;
        let mut escaped = false;
        loop {
            let Some(byte) = self.next_byte()? else {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "unexpected end of transcript item",
                ));
            };
            out.push(byte);
            if out.len() > self.max_item_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "a transcript item exceeds the per-item byte cap",
                ));
            }
            if in_string {
                if escaped {
                    escaped = false;
                } else if byte == b'\\' {
                    escaped = true;
                } else if byte == b'"' {
                    in_string = false;
                } else {
                    // Copy ordinary string bytes in runs. Leave escapes and quotes
                    // to the state machine, including at a refill boundary.
                    let remaining = &self.buffer[self.position..self.filled];
                    let len = remaining
                        .iter()
                        .position(|b| matches!(b, b'\\' | b'"'))
                        .unwrap_or(remaining.len())
                        .min(self.max_item_bytes - out.len());
                    out.extend_from_slice(&remaining[..len]);
                    self.position += len;
                }
                continue;
            }
            match byte {
                b'"' => in_string = true,
                b'{' | b'[' => depth += 1,
                b'}' | b']' => {
                    depth -= 1;
                    if depth == 0 {
                        return Ok(());
                    }
                }
                _ => {}
            }
        }
    }
}

struct ItemStreamResult {
    item_count: u64,
    decompressed_bytes: u64,
}

/// Streams, validates, and visits every item in the package's `items` part.
fn stream_items(
    package: &Package,
    part: &PackagePart,
    through_item_id: &str,
    limits: ImportLimits,
    mut visit: impl FnMut(Value) -> Result<(), ImportError>,
) -> Result<ItemStreamResult, ImportError> {
    let mut file = File::open(&package.path)
        .map_err(|error| ImportError::invalid(format!("cannot open package: {error}")))?;
    file.seek(SeekFrom::Start(part.offset))
        .map_err(io_invalid)?;
    let limited = file.take(part.length);
    let mut hashing = HashingReader {
        inner: limited,
        hash: Sha256::new(),
    };
    let mut decoder = MultiGzDecoder::new(BufReader::with_capacity(BUFFER_BYTES, &mut hashing));
    let mut raw = Vec::with_capacity(BUFFER_BYTES);
    let mut item_count = 0u64;
    let mut ids: HashSet<String> = HashSet::new();
    let decompressed_bytes;
    {
        let mut capped = CappedReader::new(&mut decoder, limits.max_json_bytes);
        let mut scanner = ItemScanner::new(&mut capped, limits.max_item_bytes);
        while scanner
            .next_value(&mut raw)
            .map_err(|error| {
                ImportError::invalid(format!("part {} is unreadable: {error}", part.name))
            })?
            .is_some()
        {
            item_count += 1;
            if item_count > limits.max_items {
                return Err(ImportError::invalid("transcript exceeds the item cap"));
            }
            let (item, id) = normalize_item(&raw, item_count)?;
            if !ids.insert(id) {
                return Err(ImportError::invalid("inconsistent transcript"));
            }
            visit(item)?;
        }
        decompressed_bytes = capped.seen();
    }
    // Drain any compressed bytes the decoder did not need so the hash covers
    // the whole part before it is compared with the header.
    let mut sink = [0u8; 8 * 1024];
    loop {
        let count = hashing.read(&mut sink).map_err(io_invalid)?;
        if count == 0 {
            break;
        }
    }
    let digest = hex::encode(hashing.hash.finalize());
    if digest != part.sha256 {
        return Err(ImportError::invalid(format!(
            "part {} is corrupt",
            part.name
        )));
    }
    if !ids.contains(through_item_id) {
        return Err(ImportError::invalid("inconsistent transcript"));
    }
    Ok(ItemStreamResult {
        item_count,
        decompressed_bytes,
    })
}

// ---------------------------------------------------------------------------
// Item validation (the persistedRuntimeItemSchema contract)
// ---------------------------------------------------------------------------

const ITEM_STATES: [&str; 3] = ["started", "updated", "completed"];

/// Mirrors `persistedRuntimeItemSchema.parse` for one item: required fields,
/// closed `state` values, zod's unknown-key stripping, and schema key order.
fn normalize_item(raw: &[u8], ordinal: u64) -> Result<(Value, String), ImportError> {
    let mut value: Value = serde_json::from_slice(raw).map_err(|error| {
        ImportError::invalid(format!("item {ordinal} is not valid JSON: {error}"))
    })?;
    let map = value
        .as_object_mut()
        .ok_or_else(|| ImportError::invalid(format!("item {ordinal} is not an object")))?;
    let id = map
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| ImportError::invalid(format!("item {ordinal} has no id")))?
        .to_string();
    map.get("type")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| ImportError::invalid(format!("item {ordinal} has no type")))?;
    map.get("state")
        .and_then(Value::as_str)
        .filter(|state| ITEM_STATES.contains(state))
        .ok_or_else(|| ImportError::invalid(format!("item {ordinal} has an invalid state")))?;
    map.get("streams")
        .and_then(Value::as_object)
        .filter(|streams| streams.values().all(Value::is_string))
        .ok_or_else(|| ImportError::invalid(format!("item {ordinal} has invalid streams")))?;
    if map
        .get("parentItemId")
        .is_some_and(|parent| !parent.is_string())
    {
        return Err(ImportError::invalid(format!(
            "item {ordinal} has an invalid parentItemId"
        )));
    }
    const FIELDS: [&str; 6] = ["id", "type", "state", "payload", "streams", "parentItemId"];
    let mut order = FIELDS.into_iter();
    if map.keys().all(|key| order.any(|field| field == key)) {
        return Ok((value, id));
    }
    // Move the validated fields in schema order, including potentially large payloads.
    let mut normalized = Map::with_capacity(FIELDS.len());
    for field in FIELDS {
        if let Some((key, value)) = map.swap_remove_entry(field) {
            normalized.insert(key, value);
        }
    }
    Ok((Value::Object(normalized), id))
}

// ---------------------------------------------------------------------------
// Attachment path rewriting (`rewriteAttachmentPaths` in the service)
// ---------------------------------------------------------------------------

fn rewrite_attachment_paths(item: &mut Value, moved: &HashMap<String, String>) {
    if moved.is_empty() {
        return;
    }
    let Some(map) = item.as_object_mut() else {
        return;
    };
    let item_type = map.get("type").and_then(Value::as_str).unwrap_or("");
    if item_type != "user_message" && item_type != "assistant_message" {
        return;
    }
    let Some(payload) = map.get_mut("payload").and_then(Value::as_object_mut) else {
        return;
    };
    let Some(content) = payload.get_mut("content").and_then(Value::as_array_mut) else {
        return;
    };
    for entry in content.iter_mut() {
        let Some(block) = entry.as_object_mut() else {
            continue;
        };
        let kind = block
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if kind != "image" && kind != "file" {
            continue;
        }
        let Some(target) = block
            .get("path")
            .and_then(Value::as_str)
            .and_then(|path| moved.get(path))
            .cloned()
        else {
            continue;
        };
        block.insert("path".to_string(), Value::String(target.clone()));
        if kind == "image" {
            block.insert(
                "dataUrl".to_string(),
                Value::String(to_local_file_url(&target)),
            );
        }
    }
}

/// `toLocalFileUrl` in `src/shared/promptContent.ts`.
fn to_local_file_url(absolute_path: &str) -> String {
    format!(
        "poracode-local://local{}",
        encode_absolute_path_for_url(absolute_path)
    )
}

fn encode_absolute_path_for_url(absolute_path: &str) -> String {
    let normalized = absolute_path.replace('\\', "/");
    let path = if normalized.starts_with('/') {
        normalized
    } else {
        format!("/{normalized}")
    };
    let mut out = String::with_capacity(path.len() + 16);
    for (index, segment) in path.split('/').enumerate() {
        if index > 0 {
            out.push('/');
        }
        if segment.is_empty() {
            continue;
        }
        // Leave `C:` unencoded so the pathname stays `/C:/Users/…`.
        if index == 1 && is_windows_drive_segment(segment) {
            out.push_str(segment);
        } else {
            encode_uri_component(segment, &mut out);
        }
    }
    out
}

fn is_windows_drive_segment(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// `encodeURIComponent` for one path segment.
fn encode_uri_component(segment: &str, out: &mut String) {
    for byte in segment.bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if keep {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push(
                char::from_digit(u32::from(byte) >> 4, 16)
                    .unwrap_or('0')
                    .to_ascii_uppercase(),
            );
            out.push(
                char::from_digit(u32::from(byte) & 0x0f, 16)
                    .unwrap_or('0')
                    .to_ascii_uppercase(),
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Database import
// ---------------------------------------------------------------------------

struct ThreadRequest {
    thread: Value,
    sort_order: i64,
    turns: Vec<Value>,
    attachment_paths: HashMap<String, String>,
}

fn read_thread_request(path: &Path) -> Result<ThreadRequest, ImportError> {
    let bytes = std::fs::read(path).map_err(|error| {
        ImportError::bad_request(format!("cannot read thread request: {error}"))
    })?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|error| {
        ImportError::bad_request(format!("thread request is not JSON: {error}"))
    })?;
    let map = value
        .as_object()
        .ok_or_else(|| ImportError::bad_request("thread request must be an object"))?;
    let thread = map
        .get("thread")
        .cloned()
        .ok_or_else(|| ImportError::bad_request("thread request has no thread"))?;
    let sort_order = map
        .get("sortOrder")
        .and_then(Value::as_i64)
        .unwrap_or_default();
    let turns = map
        .get("turns")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut attachment_paths = HashMap::new();
    if let Some(paths) = map.get("attachmentPaths").and_then(Value::as_object) {
        for (source, target) in paths {
            if let Some(target) = target.as_str() {
                attachment_paths.insert(source.clone(), target.to_string());
            }
        }
    }
    Ok(ThreadRequest {
        thread,
        sort_order,
        turns,
        attachment_paths,
    })
}

// Count flushed bytes below the buffer so JSON fragments need no temporary string.
struct CountedFile {
    file: File,
    bytes: u64,
}

impl Write for CountedFile {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        let written = self.file.write(data)?;
        self.bytes += written as u64;
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

fn buffered_output(file: File) -> BufWriter<CountedFile> {
    BufWriter::with_capacity(BUFFER_BYTES, CountedFile { file, bytes: 0 })
}

/// Writes the fork-context JSON array (`JSON.stringify(items)`) to a scratch
/// file so the row can be filled with incremental blob I/O.
struct ForkContextWriter {
    path: PathBuf,
    file: BufWriter<CountedFile>,
    empty: bool,
    finished: bool,
}

impl ForkContextWriter {
    fn create(path: PathBuf) -> Result<Self, ImportError> {
        let file = File::create(&path).map_err(|error| {
            ImportError::database(format!("cannot create fork context scratch file: {error}"))
        })?;
        let mut writer = Self {
            path,
            file: buffered_output(file),
            empty: true,
            finished: false,
        };
        writer.file.write_all(b"[").map_err(Self::write_error)?;
        Ok(writer)
    }

    fn write_error(error: io::Error) -> ImportError {
        ImportError::database(format!("cannot write fork context scratch file: {error}"))
    }

    fn push(&mut self, item: &Value) -> Result<(), ImportError> {
        if !self.empty {
            self.file.write_all(b",").map_err(Self::write_error)?;
        }
        self.empty = false;
        write_json(&mut self.file, item).map_err(Self::write_error)
    }

    fn finish(mut self) -> Result<(PathBuf, u64), ImportError> {
        self.file.write_all(b"]").map_err(Self::write_error)?;
        self.file.flush().map_err(|error| {
            ImportError::database(format!("cannot flush fork context scratch file: {error}"))
        })?;
        self.finished = true;
        Ok((self.path.clone(), self.file.get_ref().bytes))
    }
}

impl Drop for ForkContextWriter {
    fn drop(&mut self) {
        if !self.finished {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

fn write_database_import(
    connection: &mut Connection,
    package: &Package,
    items_part: &PackagePart,
    request: &ThreadRequest,
    through_item_id: &str,
    thread_file: &Path,
    limits: ImportLimits,
) -> Result<ImportSummary, ImportError> {
    let thread_id = request
        .thread
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| ImportError::bad_request("thread has no id"))?
        .to_string();
    let project_id = request
        .thread
        .get("projectId")
        .and_then(Value::as_str)
        .ok_or_else(|| ImportError::bad_request("thread has no projectId"))?
        .to_string();
    // Take the write lock up front. A deferred transaction starts as a reader
    // and fails its later lock upgrade immediately; IMMEDIATE waits on
    // `busy_timeout` instead, so concurrent SQLite writers queue.
    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql_failed)
        .map_err(op_error)?;
    if thread_exists(&tx, &thread_id) {
        return Err(ImportError::new("thread-exists", "Thread already exists."));
    }
    if !project_exists(&tx, &project_id) {
        return Err(ImportError::new(
            "project-missing",
            "The transfer target project is unavailable.",
        ));
    }
    let options = ThreadUpsertOptions {
        runtime_owner: None,
        write_thread_status_source: true,
        write_error_message: true,
    };
    run_thread_upsert(&tx, &request.thread, request.sort_order, &options).map_err(op_error)?;
    tx.execute(
        "INSERT OR IGNORE INTO main_created_threads (thread_id) VALUES (?)",
        [&thread_id],
    )
    .map_err(sql_failed)
    .map_err(op_error)?;
    for table in [
        "thread_runtime_item_stream_heads",
        "thread_runtime_item_stream_chunks",
        "thread_runtime_item_stream_state",
    ] {
        tx.execute(
            &format!("DELETE FROM {table} WHERE thread_id = ?"),
            [&thread_id],
        )
        .map_err(sql_failed)
        .map_err(op_error)?;
    }

    let mut fork = ForkContextWriter::create(thread_file.with_extension("fork-context.json"))?;
    let standard_triggers = has_standard_import_triggers(&tx);
    let mut skipped_resets = 0i64;
    let mut position = 0i64;
    let stream = stream_items(package, items_part, through_item_id, limits, |mut item| {
        rewrite_attachment_paths(&mut item, &request.attachment_paths);
        if let Some(map) = item.as_object()
            && let Some(id) = map.get("id").and_then(Value::as_str)
            && let Some(streams) = map.get("streams").and_then(Value::as_object)
        {
            insert_item_row(&tx, &thread_id, id, position, map)?;
            // The thread was cleared and stream_items rejects duplicate ids before
            // visiting. Only searchable messages need the UPDATE's search revision.
            if standard_triggers && streams.is_empty() && !is_searchable_message(map) {
                skipped_resets += 1;
            } else {
                write_item_streams(&tx, &thread_id, id, streams).map_err(op_error)?;
            }
        }
        fork.push(&item)?;
        position += 1;
        Ok(())
    })?;

    // Each omitted UPDATE would also fire history_revision_thread_runtime_items_update.
    // The INSERT trigger already created the revision row. Keep its incarnation.
    if skipped_resets != 0 {
        tx.execute(
            "UPDATE thread_history_revisions SET revision = revision + ? WHERE thread_id = ?",
            params![skipped_resets, thread_id],
        )
        .map_err(sql_failed)
        .map_err(op_error)?;
    }
    write_completed_turns(&tx, &thread_id, &request.turns).map_err(op_error)?;
    let (fork_path, fork_bytes) = fork.finish()?;
    let written = write_fork_context(&tx, &thread_id, &fork_path, fork_bytes).map_err(op_error);
    // The scratch file holds the whole conversation, so it never outlives us.
    let _ = std::fs::remove_file(&fork_path);
    written?;
    tx.commit().map_err(sql_failed).map_err(op_error)?;
    Ok(ImportSummary {
        item_count: stream.item_count,
        decompressed_bytes: stream.decompressed_bytes,
        through_item_id: String::new(),
        peak_rss_bytes: 0,
        items_out_bytes: None,
    })
}

fn is_searchable_message(map: &Map<String, Value>) -> bool {
    !map.contains_key("parentItemId")
        && matches!(
            map.get("type").and_then(Value::as_str),
            Some("user_message" | "assistant_message")
        )
}

fn insert_item_row(
    connection: &Connection,
    thread_id: &str,
    item_id: &str,
    position: i64,
    map: &Map<String, Value>,
) -> Result<(), ImportError> {
    let (installed_payload, refs) =
        externalize_payload(connection, map.get("payload"), None).map_err(op_error)?;
    connection
        .execute_cached(
            "INSERT INTO thread_runtime_items \
             (thread_id, item_id, position, type, state, payload, streams, parent_item_id) \
             VALUES (?, ?, ?, ?, ?, ?, '{}', ?) \
             ON CONFLICT(thread_id, item_id) DO UPDATE SET \
               position = excluded.position, type = excluded.type, state = excluded.state, \
               payload = excluded.payload, streams = excluded.streams, \
               parent_item_id = excluded.parent_item_id",
            params![
                thread_id,
                item_id,
                position,
                map.get("type").and_then(Value::as_str).unwrap_or(""),
                map.get("state").and_then(Value::as_str).unwrap_or(""),
                installed_payload,
                map.get("parentItemId").and_then(Value::as_str)
            ],
        )
        .map_err(sql_failed)
        .map_err(op_error)?;
    if !refs.is_empty() {
        sync_item_refs(connection, thread_id, item_id, &refs, &[]).map_err(op_error)?;
    }
    Ok(())
}

fn write_completed_turns(
    connection: &Connection,
    thread_id: &str,
    turns: &[Value],
) -> Result<(), OpError> {
    connection
        .execute(
            "DELETE FROM thread_completed_turns WHERE thread_id = ? AND idx >= ?",
            params![thread_id, turns.len() as i64],
        )
        .map_err(sql_failed)?;
    let mut statement = connection
        .prepare(
            "INSERT INTO thread_completed_turns \
             (thread_id, idx, started_at, ended_at, anchor_item_id) \
             VALUES (?, ?, ?, ?, ?) \
             ON CONFLICT(thread_id, idx) DO UPDATE SET \
               started_at = excluded.started_at, ended_at = excluded.ended_at, \
               anchor_item_id = excluded.anchor_item_id",
        )
        .map_err(sql_failed)?;
    for (index, turn) in turns.iter().enumerate() {
        let Some(map) = turn.as_object() else {
            return Err(OpError::err("turn must be an object"));
        };
        statement
            .execute(params![
                thread_id,
                index as i64,
                map.get("startedAt").and_then(Value::as_str).unwrap_or(""),
                map.get("endedAt").and_then(Value::as_str).unwrap_or(""),
                map.get("anchorItemId").and_then(Value::as_str)
            ])
            .map_err(sql_failed)?;
    }
    Ok(())
}

/// Fills `thread_fork_contexts.content` with the scratch file through
/// incremental blob I/O, keeping the value TEXT for existing readers.
fn write_fork_context(
    connection: &Connection,
    thread_id: &str,
    path: &Path,
    bytes: u64,
) -> Result<(), OpError> {
    if bytes == 0 {
        return Err(OpError::err("fork context is empty"));
    }
    connection
        .execute(
            "INSERT INTO thread_fork_contexts (thread_id, version, content, delivered) \
             VALUES (?, 1, CAST(zeroblob(?) AS TEXT), 0)",
            params![thread_id, bytes as i64],
        )
        .map_err(sql_failed)?;
    let rowid: i64 = connection
        .query_row(
            "SELECT rowid FROM thread_fork_contexts WHERE thread_id = ?",
            [thread_id],
            |row| row.get(0),
        )
        .map_err(sql_failed)?;
    let mut blob = connection
        .blob_open("main", "thread_fork_contexts", "content", rowid, false)
        .map_err(sql_failed)?;
    let mut source = File::open(path).map_err(|error| OpError::err(error.to_string()))?;
    let mut chunk = vec![0u8; 1024 * 1024];
    loop {
        let count = source
            .read(&mut chunk)
            .map_err(|error| OpError::err(error.to_string()))?;
        if count == 0 {
            break;
        }
        blob.write_all(&chunk[..count])
            .map_err(|error| OpError::err(error.to_string()))?;
    }
    Ok(())
}

fn thread_exists(connection: &Connection, thread_id: &str) -> bool {
    connection
        .query_row("SELECT 1 FROM threads WHERE id = ?", [thread_id], |row| {
            row.get::<_, i64>(0)
        })
        .is_ok()
}

fn project_exists(connection: &Connection, project_id: &str) -> bool {
    connection
        .query_row("SELECT 1 FROM projects WHERE id = ?", [project_id], |row| {
            row.get::<_, i64>(0)
        })
        .is_ok()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use std::path::{Path, PathBuf};

    use flate2::Compression;
    use flate2::write::GzEncoder;
    use rusqlite::Connection;
    use serde_json::{Value, json};
    use tempfile::TempDir;

    use super::{
        ImportError, ImportLimits, ImportMode, encode_absolute_path_for_url, import_transfer,
        import_transfer_with_limits, to_local_file_url,
    };
    use crate::base_schema::BASE_SCHEMA_DDL;
    use crate::migrations::run_database_migrations;

    fn item(id: &str) -> Value {
        json!({
            "id": id,
            "type": "assistant_message",
            "state": "completed",
            "payload": { "content": [{ "kind": "text", "text": id }] },
            "streams": { "assistant_text": id },
        })
    }

    fn write_package(dir: &Path, items: &[Value], through_item_id: &str) -> PathBuf {
        write_package_with_items_bytes(
            dir,
            &crate::js_json::json_string(&Value::Array(items.to_vec())),
            through_item_id,
        )
    }

    fn write_package_with_items_bytes(
        dir: &Path,
        items_json: &str,
        through_item_id: &str,
    ) -> PathBuf {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        std::io::Write::write_all(&mut encoder, items_json.as_bytes()).unwrap();
        let compressed = encoder.finish().unwrap();
        let sha = crate::migrations::transforms::sha256_hex(&compressed);
        let header = json!({
            "formatVersion": 1,
            "createdAt": "2026-01-01T00:00:00Z",
            "source": { "hostId": "host-a", "hostLabel": "Laptop" },
            "thread": {
                "id": "thread-1",
                "title": "Moved",
                "agentKind": "codex",
                "config": { "model": "gpt-5" },
                "presentationMode": "gui",
                "createdAt": "2026-01-01T00:00:00Z",
                "starred": true,
            },
            "transcript": { "throughItemId": through_item_id, "turns": [] },
            "git": null,
            "attachments": [],
            "parts": [{ "name": "items", "length": compressed.len(), "sha256": sha }],
        });
        let header_bytes = serde_json::to_vec(&header).unwrap();
        let mut file_bytes = Vec::new();
        file_bytes.extend_from_slice(b"PCTXFR01");
        file_bytes.extend_from_slice(&(header_bytes.len() as u32).to_be_bytes());
        file_bytes.extend_from_slice(&header_bytes);
        file_bytes.extend_from_slice(&compressed);
        let path = dir.join("package.bin");
        std::fs::write(&path, file_bytes).unwrap();
        path
    }

    fn thread_request(thread_id: &str) -> Value {
        json!({
            "sortOrder": -1,
            "attachmentPaths": {},
            "thread": {
                "id": thread_id,
                "projectId": "project-1",
                "title": "Moved",
                "agentKind": "codex",
                "config": { "model": "gpt-5" },
                "status": "inactive",
                "attention": "none",
                "canResumeWithConfig": true,
                "archived": false,
                "done": false,
                "starred": true,
                "presentationMode": "gui",
                "threadStatusSource": "server",
                "forkedFrom": {
                    "version": 1,
                    "threadId": "thread-1",
                    "title": "Moved",
                    "throughItemId": "a1",
                    "inheritedTurnCount": 1,
                    "contextStrategy": "transcript",
                },
                "createdAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-01T00:00:01Z",
            },
            "turns": [
                { "startedAt": "2026-01-01T00:00:00Z", "endedAt": "2026-01-01T00:00:01Z", "anchorItemId": "a1" },
            ],
        })
    }

    #[test]
    fn a_refused_fork_context_leaves_no_scratch_file() {
        let dir = TempDir::new().unwrap();
        let package = write_package(dir.path(), &[item("a1")], "a1");
        let database = dir.path().join("state.sqlite");
        migrated_database(&database);
        Connection::open(&database)
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER deny BEFORE INSERT ON thread_fork_contexts
                 BEGIN SELECT RAISE(ABORT, 'refused'); END;",
            )
            .unwrap();
        let thread_file = dir.path().join("thread.json");
        std::fs::write(&thread_file, thread_request("moved").to_string()).unwrap();
        let mode = ImportMode::Database {
            database: &database,
            thread_file: &thread_file,
        };
        let error = import_transfer(&package, mode, &mut Vec::new())
            .err()
            .unwrap();
        assert!(error.message.contains("refused"), "{}", error.message);
        let left: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name.contains("fork-context"))
            .collect();
        assert!(left.is_empty(), "{left:?}");
    }

    fn migrated_database(path: &Path) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(BASE_SCHEMA_DDL).unwrap();
        run_database_migrations(&conn, 0).unwrap();
        conn.execute(
            "INSERT INTO projects (id, name, location_kind, location_path, created_at) \
             VALUES ('project-1', 'Widgets', 'posix', '/repo', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
    }

    fn read_summary(out: &[u8]) -> Value {
        let text = String::from_utf8(out.to_vec()).unwrap();
        serde_json::from_str(text.trim()).unwrap()
    }

    #[test]
    fn imports_a_valid_package_into_the_database() {
        let dir = TempDir::new().unwrap();
        let items = [
            item("u1"),
            item("a1"),
            json!({"id":"a2","type":"x","state":"started","streams":{}}),
            json!({"id":"a3","type":"assistant_message","state":"completed","streams":{}}),
        ];
        let package = write_package(dir.path(), &items, "a3");
        let db = dir.path().join("state.sqlite");
        migrated_database(&db);
        let request_path = dir.path().join("request.json");
        std::fs::write(
            &request_path,
            serde_json::to_vec(&thread_request("moved-1")).unwrap(),
        )
        .unwrap();
        let mut out = Vec::new();
        let summary = import_transfer(
            &package,
            ImportMode::Database {
                database: &db,
                thread_file: &request_path,
            },
            &mut out,
        )
        .unwrap();
        assert_eq!(summary.item_count, 4);
        assert_eq!(read_summary(&out)["itemCount"], 4);

        let conn = Connection::open(&db).unwrap();
        let (title, status, presentation, starred, forked): (String, String, String, i64, String) =
            conn.query_row(
                "SELECT title, status, presentation_mode, starred, forked_from FROM threads WHERE id = 'moved-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
            )
            .unwrap();
        assert_eq!(title, "Moved");
        assert_eq!(status, "inactive");
        assert_eq!(presentation, "gui");
        assert_eq!(starred, 1);
        assert!(forked.contains("\"throughItemId\":\"a1\""));

        let ids: Vec<String> = conn
            .prepare(
                "SELECT item_id FROM thread_runtime_items WHERE thread_id = 'moved-1' ORDER BY position",
            )
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(ids, ["u1", "a1", "a2", "a3"]);
        // Both empty-stream items advance history. Only the message also
        // advances the search queue on the reset, as in the original writer.
        let revisions: (i64, i64) = conn
            .query_row(
                "SELECT h.revision, p.revision FROM thread_history_revisions h
             JOIN conversation_search_pending p USING (thread_id)
             WHERE h.thread_id = 'moved-1' AND p.item_id = 'a3'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(revisions, (14, 12));
        let stream_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM thread_runtime_item_stream_heads WHERE thread_id = 'moved-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stream_rows, 2);
        let streams_column: String = conn
            .query_row(
                "SELECT streams FROM thread_runtime_items WHERE thread_id = 'moved-1' AND item_id = 'a1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(streams_column, "{}");

        let (kind, content): (String, String) = conn
            .query_row(
                "SELECT typeof(content), content FROM thread_fork_contexts WHERE thread_id = 'moved-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(kind, "text");
        let context: Value = serde_json::from_str(&content).unwrap();
        assert_eq!(context.as_array().unwrap().len(), 4);
        assert_eq!(content, crate::js_json::json_string(&json!(items)));
        assert_eq!(context[0]["id"], "u1");

        let turns: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM thread_completed_turns WHERE thread_id = 'moved-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(turns, 1);
        let main_created: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM main_created_threads WHERE thread_id = 'moved-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(main_created, 1);
    }

    #[test]
    fn imports_in_parse_only_mode_and_writes_ndjson() {
        let dir = TempDir::new().unwrap();
        let package = write_package(dir.path(), &[item("u1"), item("a1")], "a1");
        let items_out = dir.path().join("items.ndjson");
        let mut out = Vec::new();
        let summary = import_transfer(
            &package,
            ImportMode::ParseOnly {
                items_out: Some(&items_out),
            },
            &mut out,
        )
        .unwrap();
        assert_eq!(summary.item_count, 2);
        assert_eq!(
            summary.items_out_bytes,
            Some(std::fs::metadata(&items_out).unwrap().len())
        );
        let lines: Vec<String> = std::fs::read_to_string(&items_out)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        assert_eq!(lines.len(), 2);
        let first: Value = serde_json::from_str(&lines[0]).unwrap();
        assert_eq!(first["id"], "u1");
        assert_eq!(first["state"], "completed");
    }

    #[test]
    fn rejects_a_package_with_the_wrong_magic() {
        let dir = TempDir::new().unwrap();
        let package = write_package(dir.path(), &[item("a1")], "a1");
        let mut bytes = std::fs::read(&package).unwrap();
        bytes[..8].copy_from_slice(b"PCTXFR99");
        std::fs::write(&package, bytes).unwrap();
        let error = import_transfer(
            &package,
            ImportMode::ParseOnly { items_out: None },
            &mut Vec::new(),
        )
        .unwrap_err();
        assert_eq!(error.code, "invalid-package");
    }

    #[test]
    fn rejects_a_corrupt_items_part_checksum() {
        let dir = TempDir::new().unwrap();
        let package = write_package(dir.path(), &[item("a1")], "a1");
        let mut bytes = std::fs::read(&package).unwrap();
        let header_length = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
        let part_offset = 12 + header_length;
        let last = bytes.len() - 1;
        bytes[last] ^= 0x01;
        assert!(part_offset < last);
        std::fs::write(&package, bytes).unwrap();
        let error = import_transfer(
            &package,
            ImportMode::ParseOnly { items_out: None },
            &mut Vec::new(),
        )
        .unwrap_err();
        assert_eq!(error.code, "invalid-package");
        assert!(error.message.contains("corrupt"), "{}", error.message);
    }

    #[test]
    fn rejects_trailing_commas_and_bytes_after_the_transcript() {
        let dir = TempDir::new().unwrap();
        for suffix in [", ]", "] {}", "] not-json"] {
            let json = format!("[{}{suffix}", item("a1"));
            let package = write_package_with_items_bytes(dir.path(), &json, "a1");
            let result = import_transfer(
                &package,
                ImportMode::ParseOnly { items_out: None },
                &mut Vec::new(),
            );
            assert_eq!(result.unwrap_err().code, "invalid-package", "{suffix}");
        }
    }

    #[test]
    fn rejects_duplicate_item_ids() {
        let dir = TempDir::new().unwrap();
        let package = write_package(dir.path(), &[item("a1"), item("a1")], "a1");
        let error = import_transfer(
            &package,
            ImportMode::ParseOnly { items_out: None },
            &mut Vec::new(),
        )
        .unwrap_err();
        assert_eq!(error.code, "invalid-package");
        assert!(
            error.message.contains("inconsistent transcript"),
            "{}",
            error.message
        );
    }

    #[test]
    fn rejects_a_missing_through_item_id() {
        let dir = TempDir::new().unwrap();
        let package = write_package(dir.path(), &[item("a1")], "missing");
        let error = import_transfer(
            &package,
            ImportMode::ParseOnly { items_out: None },
            &mut Vec::new(),
        )
        .unwrap_err();
        assert_eq!(error.code, "invalid-package");
        assert!(
            error.message.contains("inconsistent transcript"),
            "{}",
            error.message
        );
    }

    #[test]
    fn enforces_the_decompressed_byte_cap() {
        let dir = TempDir::new().unwrap();
        let package = write_package(dir.path(), &[item("a1"), item("a2")], "a2");
        let limits = ImportLimits {
            max_json_bytes: 120,
            ..ImportLimits::default()
        };
        let error = import_transfer_with_limits(
            &package,
            ImportMode::ParseOnly { items_out: None },
            &mut Vec::new(),
            limits,
        )
        .unwrap_err();
        assert_eq!(error.code, "invalid-package");
        assert!(error.message.contains("byte cap"), "{}", error.message);

        let scan = |input: &[u8], cap| {
            let mut reader = input;
            let mut scanner = super::ItemScanner::new(&mut reader, cap);
            let mut raw = Vec::new();
            scanner.next_value(&mut raw)?;
            assert!(scanner.next_value(&mut raw)?.is_none());
            Ok::<_, std::io::Error>(raw)
        };
        let exact = br#"[{"x":"abcdef"}]"#;
        let n = exact.len() - 2;
        assert_eq!(scan(exact, n).unwrap(), &exact[1..=n]);
        // 'a' consumes the last allowed byte before the scanner copies the run.
        for (input, cap) in [
            (br#"[{"x":"abcdefg"}]"#.as_slice(), n),
            (exact.as_slice(), 7),
        ] {
            let error = scan(input, cap).unwrap_err();
            assert_eq!(
                error.to_string(),
                "a transcript item exceeds the per-item byte cap"
            );
        }
        for escape in [br#"\""#, br#"\\"#] {
            let mut input = br#"[{"x":""#.to_vec();
            input.resize(super::BUFFER_BYTES - 1, b'a');
            input.extend_from_slice(escape);
            input.extend_from_slice(br#""}]"#);
            let raw = scan(&input, input.len() - 2).unwrap();
            assert_eq!(raw, &input[1..input.len() - 1]);
        }
    }

    #[test]
    fn enforces_the_item_count_cap() {
        let dir = TempDir::new().unwrap();
        let package = write_package(dir.path(), &[item("a1"), item("a2"), item("a3")], "a3");
        let limits = ImportLimits {
            max_items: 2,
            ..ImportLimits::default()
        };
        let error = import_transfer_with_limits(
            &package,
            ImportMode::ParseOnly { items_out: None },
            &mut Vec::new(),
            limits,
        )
        .unwrap_err();
        assert_eq!(error.code, "invalid-package");
        assert!(error.message.contains("item cap"), "{}", error.message);

        // A stream reset can abort before a later item exceeds the cap.
        let database = dir.path().join("state.sqlite");
        migrated_database(&database);
        let db = Connection::open(&database).unwrap();
        assert!(super::has_standard_import_triggers(&db));
        // A formatting-only change is harmless, but a different body under the
        // same name must not suppress the UPDATE or its side effects.
        let reset: String = db
            .query_row(
                "SELECT sql FROM sqlite_schema WHERE name = 'runtime_stream_head_seed_reset'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        db.execute_batch("DROP TRIGGER runtime_stream_head_seed_reset;
            CREATE TRIGGER runtime_stream_head_seed_reset BEFORE UPDATE OF streams ON thread_runtime_items
            BEGIN SELECT RAISE(ABORT, 'changed'); END;").unwrap();
        assert!(!super::has_standard_import_triggers(&db));
        db.execute_batch("DROP TRIGGER runtime_stream_head_seed_reset")
            .unwrap();
        db.execute_batch(&reset.replace("BEFORE UPDATE", "BEFORE   UPDATE"))
            .unwrap();
        assert!(super::has_standard_import_triggers(&db));
        db.execute_batch("CREATE TRIGGER unrelated AFTER INSERT ON projects BEGIN SELECT 1; END;")
            .unwrap();
        assert!(super::has_standard_import_triggers(&db));
        db.execute_batch(
            "CREATE TRIGGER observe AFTER UPDATE ON thread_history_revisions BEGIN SELECT 1; END;",
        )
        .unwrap();
        assert!(!super::has_standard_import_triggers(&db));
        db.execute_batch(
            "DROP TRIGGER observe;
            CREATE TEMP TRIGGER local AFTER INSERT ON projects BEGIN SELECT 1; END;",
        )
        .unwrap();
        assert!(!super::has_standard_import_triggers(&db));
        db.execute_batch("DROP TRIGGER temp.local").unwrap();
        assert!(super::has_standard_import_triggers(&db));
        db.execute_batch(
            "CREATE TRIGGER deny BEFORE UPDATE OF streams ON thread_runtime_items
             WHEN NEW.item_id = 'a2' BEGIN SELECT RAISE(ABORT, 'refused reset'); END;",
        )
        .unwrap();
        let thread_file = dir.path().join("thread.json");
        std::fs::write(&thread_file, thread_request("moved").to_string()).unwrap();
        let empty = |id: &str| json!({"id": id, "type": "x", "state": "started", "streams": {}});
        let package = write_package(dir.path(), &[empty("a1"), empty("a2"), empty("a3")], "a3");
        let error = import_transfer_with_limits(
            &package,
            ImportMode::Database {
                database: &database,
                thread_file: &thread_file,
            },
            &mut Vec::new(),
            limits,
        )
        .unwrap_err();
        assert!(error.message.contains("refused reset"), "{}", error.message);
        assert!(!super::thread_exists(&db, "moved"));
        assert!(!thread_file.with_extension("fork-context.json").exists());
    }

    #[test]
    fn refuses_a_thread_that_already_exists() {
        let dir = TempDir::new().unwrap();
        let package = write_package(dir.path(), &[item("a1")], "a1");
        let db = dir.path().join("state.sqlite");
        migrated_database(&db);
        let request_path = dir.path().join("request.json");
        std::fs::write(
            &request_path,
            serde_json::to_vec(&thread_request("moved-1")).unwrap(),
        )
        .unwrap();
        let mode = || ImportMode::Database {
            database: &db,
            thread_file: &request_path,
        };
        import_transfer(&package, mode(), &mut Vec::new()).unwrap();
        let error = import_transfer(&package, mode(), &mut Vec::new()).unwrap_err();
        assert_eq!(error.code, "thread-exists");
    }

    #[test]
    fn rewrites_attachment_paths_like_the_service() {
        let mut item = json!({
            "id": "u1",
            "type": "user_message",
            "state": "completed",
            "payload": { "content": [
                { "kind": "image", "path": "/old/a.png" },
                { "kind": "file", "path": "/old/b.txt" },
                { "kind": "text", "text": "hi" },
            ] },
            "streams": {},
        });
        let mut moved = std::collections::HashMap::new();
        moved.insert("/old/a.png".to_string(), "/new/a b.png".to_string());
        moved.insert("/old/b.txt".to_string(), "/new/b.txt".to_string());
        super::rewrite_attachment_paths(&mut item, &moved);
        assert_eq!(item["payload"]["content"][0]["path"], "/new/a b.png");
        assert_eq!(
            item["payload"]["content"][0]["dataUrl"],
            "poracode-local://local/new/a%20b.png"
        );
        assert_eq!(item["payload"]["content"][1]["path"], "/new/b.txt");
        assert!(item["payload"]["content"][1].get("dataUrl").is_none());
        assert_eq!(item["payload"]["content"][2]["text"], "hi");
    }

    #[test]
    fn local_file_urls_match_the_shared_helper() {
        assert_eq!(
            to_local_file_url("/Users/me/work/a b.ts"),
            "poracode-local://local/Users/me/work/a%20b.ts"
        );
        assert_eq!(
            to_local_file_url("C:\\work\\a.ts"),
            "poracode-local://local/C:/work/a.ts"
        );
        assert_eq!(
            encode_absolute_path_for_url("/repo/100% (x)"),
            "/repo/100%25%20(x)"
        );
    }

    #[test]
    fn normalize_item_strips_unknown_keys_and_keeps_zod_order() {
        let raw = br#"{"extra":true,"streams":{},"state":"updated","type":"plan","id":"p1","parentItemId":"p0"}"#;
        let (value, id) = super::normalize_item(raw, 1).unwrap();
        assert_eq!(id, "p1");
        assert_eq!(
            crate::js_json::json_string(&value),
            r#"{"id":"p1","type":"plan","state":"updated","streams":{},"parentItemId":"p0"}"#
        );
    }

    #[test]
    fn normalize_item_rejects_a_null_parent_and_non_string_streams() {
        let raw = br#"{"id":"a","type":"t","state":"completed","streams":{},"parentItemId":null}"#;
        assert_eq!(
            super::normalize_item(raw, 1).unwrap_err().code,
            "invalid-package"
        );
        let raw = br#"{"id":"a","type":"t","state":"completed","streams":{"x":1}}"#;
        assert_eq!(
            super::normalize_item(raw, 1).unwrap_err().code,
            "invalid-package"
        );
        let raw = br#"{"id":"a","type":"t","state":"running","streams":{}}"#;
        assert_eq!(
            super::normalize_item(raw, 1).unwrap_err().code,
            "invalid-package"
        );
    }

    #[test]
    fn import_error_codes_are_stable() {
        let error = ImportError::invalid("x");
        assert_eq!(error.code, "invalid-package");
        assert!(
            error
                .message
                .starts_with("Invalid thread transfer package: ")
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn parses_proc_status_vm_hwm_in_kib() {
        let sample = "Name:\tporacode-hostdb\nVmPeak:\t   12345 kB\nVmHWM:\t    4096 kB\n";
        assert_eq!(
            super::parse_proc_status_vm_hwm_bytes(sample),
            Some(4096 * 1024)
        );
        assert_eq!(
            super::parse_proc_status_vm_hwm_bytes("VmPeak:\t100 kB\n"),
            None
        );
    }
}
