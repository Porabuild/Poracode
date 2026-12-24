//! Provider-neutral streaming JSONL usage scanner for Poracode.
//!
//! `--scan` reads one JSON request from stdin and writes aggregated per-model
//! token totals to stdout. The caller supplies the field specification, the
//! time window, the roots to scan, and an optional per-file offset cache path,
//! so no provider name or vendor field appears in this crate.
//!
//! Log files are read line by line through `BufReader`; a whole file is never
//! loaded into memory and there is no total-byte cap. The cache lets a later
//! scan skip unchanged files after one `stat`, and read only appended bytes
//! from the cached offset when a file grew. Each entry keeps the file's
//! lifetime totals plus its dedup keys; per-key contributions live in a sidecar
//! read only when a key collides across files or a file is appended to, so a
//! later scan re-runs first-wins dedup without rereading source files. Changed
//! files are parsed in parallel (bounded worker count) and merged in path order
//! so dedup stays deterministic.

pub mod cache;
pub mod fields;

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs::{self, File};
use std::hash::{BuildHasher, DefaultHasher, Hash, Hasher, RandomState};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use cache::{CACHE_VERSION, CachedFile};
pub use fields::{FieldSpec, ParsedRecord, RecordTypeFilter, TokenFieldPaths, TokenTotals};

/// Wire protocol version shared with the supervisor and `prepare-usage-scanner`.
pub const SCANNER_PROTOCOL_VERSION: u64 = 2;
/// Upper bound for the request JSON on stdin (not a log-file cap).
pub const MAX_REQUEST_BYTES: u64 = 8 * 1024 * 1024;
/// Bytes hashed from a file prefix to detect in-place rewrites.
const PREFIX_BYTES: u64 = 256;
/// Read size for log files. The 8 KiB default costs a system call per few lines.
const READ_BUFFER_BYTES: u64 = 256 * 1024;
/// Caps concurrent parser threads so a scan stays bounded on many-core hosts.
const MAX_SCAN_THREADS: usize = 8;

/// Version of the per-file keyed-contribution sidecars written next to the
/// main cache. A sidecar is read only when a key collides across files or a
/// file is appended to, so warm scans stay close to the old cache cost.
const KEYED_SIDECAR_VERSION: u32 = 1;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanRequest {
    pub roots: Vec<String>,
    pub since_ms: i64,
    pub now_ms: i64,
    /// Signature from a previous scan in the same caller context. A matching
    /// recent-file inventory returns without opening the scanner cache or logs.
    #[serde(default)]
    pub previous_signature: Option<String>,
    #[serde(default)]
    pub cache_path: Option<String>,
    pub field_spec: FieldSpec,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResponse {
    /// Opaque signature of the eligible sorted file inventory.
    pub signature: String,
    /// True when `previousSignature` matched and source files/cache were not read.
    pub unchanged: bool,
    pub per_model: BTreeMap<String, TokenTotals>,
    pub files_scanned: u64,
    pub files_cached: u64,
    pub files_ignored: u64,
    pub bytes_read: u64,
}

#[derive(Debug, Clone)]
struct FileInfo {
    path: PathBuf,
    mtime_ms: f64,
    size: u64,
}

#[derive(Debug, Clone)]
struct KeyedRecord {
    model: String,
    tokens: TokenTotals,
}

#[derive(Debug, Clone, Default)]
struct RecordTotals {
    per_model_tokens: BTreeMap<String, TokenTotals>,
    keyed: BTreeMap<String, KeyedRecord>,
}

impl RecordTotals {
    fn add(&mut self, record: ParsedRecord) {
        if let Some(key) = record.dedup_key {
            let std::collections::btree_map::Entry::Vacant(slot) = self.keyed.entry(key) else {
                return;
            };
            slot.insert(KeyedRecord {
                model: record.model.clone(),
                tokens: record.tokens,
            });
        }
        self.per_model_tokens
            .entry(record.model)
            .or_default()
            .add(&record.tokens);
    }
}

/// Lifetime totals stay reusable as the requested window shifts. The window
/// shares them until the first record outside that window.
#[derive(Debug, Default)]
struct FileAccumulator {
    lifetime: RecordTotals,
    window: Option<RecordTotals>,
    has_untimed: bool,
    /// Min/max timestamp across every accepted timestamped record, not only the
    /// ones inside the current request window.
    min_ts_ms: Option<i64>,
    max_ts_ms: Option<i64>,
    offset: u64,
    bytes_read: u64,
}

#[derive(Debug)]
struct FileResult {
    /// Lifetime entry persisted in the cache.
    entry: CachedFile,
    /// Lifetime keyed contributions persisted in the entry's sidecar.
    entry_keyed: BTreeMap<String, KeyedRecord>,
    /// Window totals when they differ from the lifetime entry.
    window: Option<RecordTotals>,
    bytes_read: u64,
}

/// One main-cache entry plus the keyed contributions to write to its sidecar
/// when this scan rewrote the file. `None` keeps an existing sidecar untouched.
#[derive(Debug)]
struct CacheEntry {
    file: CachedFile,
    keyed: Option<BTreeMap<String, KeyedRecord>>,
}

/// Per-file keyed-contribution sidecar. The file name is derived from the main
/// entry's identity, so the sidecar is never reused for a changed file. Entries
/// align with `CachedFile.seen_keys`; the model name is stored once per
/// sidecar and entries carry its index.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeyedSidecar {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    models: Vec<String>,
    /// `[model index, input, output, cache_read, cache_write]`
    #[serde(default)]
    keyed: Vec<[u64; 5]>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WindowState {
    /// Every cached record is inside the requested window.
    Valid,
    /// Every cached record is outside the window and untimed records do not
    /// exist; the file contributes nothing.
    Expired,
    /// Cached totals would mix in-window and out-of-window records; rescan the file.
    Invalid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PlanKind {
    /// Reuse the cached entry without reading the file.
    Cached,
    /// The cached entry is entirely outside the window; contribute nothing.
    Expired,
    /// Read the file (fully or from its cached offset).
    Scan,
}

#[derive(Debug)]
struct FilePlan {
    file: FileInfo,
    cached: Option<CachedFile>,
    kind: PlanKind,
    result: Option<Box<FileResult>>,
}

/// Scan the requested roots and aggregate per-model token totals.
pub fn scan(request: &ScanRequest) -> io::Result<ScanResponse> {
    let mut response = ScanResponse {
        signature: String::new(),
        unchanged: false,
        per_model: BTreeMap::new(),
        files_scanned: 0,
        files_cached: 0,
        files_ignored: 0,
        bytes_read: 0,
    };
    let roots: Vec<PathBuf> = request.roots.iter().map(PathBuf::from).collect();
    let mut discovered = BTreeSet::new();
    for root in &roots {
        collect_jsonl(root, &mut discovered);
    }

    let mut files = Vec::new();
    for path in discovered {
        let Ok(metadata) = fs::metadata(&path) else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let mtime_ms = metadata_mtime_ms(&metadata);
        if mtime_ms < request.since_ms as f64 {
            response.files_ignored += 1;
            continue;
        }
        files.push(FileInfo {
            path,
            mtime_ms,
            size: metadata.len(),
        });
    }
    files.sort_by(|left, right| left.path.cmp(&right.path));

    response.signature = inventory_signature(request, &files)?;
    if request.previous_signature.as_deref() == Some(response.signature.as_str()) {
        response.unchanged = true;
        return Ok(response);
    }
    if request.since_ms > request.now_ms {
        return Ok(response);
    }

    let cached_files = request
        .cache_path
        .as_deref()
        .map(Path::new)
        .map(cache::load)
        .filter(|cache| cache.field_spec.as_ref() == Some(&request.field_spec))
        .unwrap_or_default();
    let mut previous: BTreeMap<PathBuf, CachedFile> = cached_files
        .files
        .into_iter()
        .map(|entry| (PathBuf::from(&entry.path), entry))
        .collect();

    let mut plans = Vec::with_capacity(files.len());
    for file in files {
        let cached = previous.remove(&file.path);
        let kind = plan_kind(&file, cached.as_ref(), request);
        plans.push(FilePlan {
            file,
            cached,
            kind,
            result: None,
        });
    }

    run_tasks(&mut plans, request)?;
    let key_count = plans
        .iter()
        .map(|plan| {
            if let Some(result) = &plan.result {
                result
                    .window
                    .as_ref()
                    .map_or(result.entry_keyed.len(), |window| window.keyed.len())
            } else if plan.kind == PlanKind::Cached {
                plan.cached
                    .as_ref()
                    .map_or(0, |entry| entry.seen_keys.iter().len())
            } else {
                0
            }
        })
        .sum();
    let mut seen = HashSet::with_capacity(key_count);
    let cache_path = request.cache_path.as_deref().map(Path::new);
    // Keep entries alive across the merge so that the dedup set can borrow
    // their keys instead of allocating another copy of every key.
    for plan in &mut plans {
        if plan.kind == PlanKind::Expired {
            response.files_cached += 1;
            continue;
        }
        if plan.kind == PlanKind::Cached {
            if let (Some(entry), Some(path)) = (&plan.cached, cache_path)
                && merge_cached_entry(&mut response.per_model, &mut seen, entry, path).is_ok()
            {
                response.files_cached += 1;
                continue;
            }
            // A missing or unreadable keyed sidecar cannot be trusted.
            plan.result = Some(Box::new(rescan_file(&plan.file, request)?));
        }
        let result = plan
            .result
            .as_ref()
            .ok_or_else(|| io::Error::other("missing scan result"))?;
        response.files_scanned += 1;
        response.bytes_read += result.bytes_read;
        merge_changed(&mut response.per_model, &mut seen, result);
    }
    drop(seen);
    let Some(path) = cache_path else {
        return Ok(response);
    };
    let mut next_entries: Vec<_> = plans
        .into_iter()
        .filter_map(|plan| {
            if let Some(result) = plan.result {
                Some(CacheEntry {
                    file: result.entry,
                    keyed: Some(result.entry_keyed),
                })
            } else {
                plan.cached.map(|file| CacheEntry { file, keyed: None })
            }
        })
        .collect();

    // Keep cached entries from roots this scan did not cover (for example a
    // second Claude profile). Entries under a covered root that disappeared are
    // dropped.
    for (path, entry) in previous {
        if !roots.iter().any(|root| path.starts_with(root)) {
            next_entries.push(CacheEntry {
                file: entry,
                keyed: None,
            });
        }
    }

    save_cache(path, next_entries, &request.field_spec);
    Ok(response)
}

/// Persist the main cache and the per-file keyed sidecars it references.
///
/// Sidecars are written before the main cache so a crash leaves missing (and
/// therefore rescanned) entries rather than stale ones. Only entries rewritten
/// by this scan are written; unchanged entries keep their identity-named
/// sidecar.
fn save_cache(cache_path: &Path, entries: Vec<CacheEntry>, spec: &FieldSpec) {
    let Some(directory) = sidecar_dir(cache_path) else {
        return;
    };
    if fs::create_dir_all(&directory).is_err()
        || !fs::symlink_metadata(&directory).is_ok_and(|meta| meta.is_dir())
    {
        return;
    }
    let mut expected = BTreeSet::new();
    let mut writes = Vec::new();
    let mut files = Vec::with_capacity(entries.len());
    for entry in entries {
        let file_name = sidecar_file_name(&entry.file);
        if let Some(keyed) = entry.keyed {
            writes.push(SidecarWrite {
                path: directory.join(&file_name),
                keyed,
                created: false,
            });
        }
        files.push(entry.file);
        expected.insert(file_name);
    }
    let cache = cache::CacheFile {
        version: CACHE_VERSION,
        field_spec: Some(spec.clone()),
        files,
    };
    if write_sidecars(&mut writes)
        .and_then(|()| cache::write_json(cache_path, &cache))
        .is_ok()
    {
        prune_sidecars(&directory, &expected);
    } else {
        for write in writes {
            if write.created {
                let _ = fs::remove_file(write.path);
            }
        }
    }
}

struct SidecarWrite {
    path: PathBuf,
    keyed: BTreeMap<String, KeyedRecord>,
    created: bool,
}

/// New sidecars become visible only when the main cache is replaced.
fn write_sidecars(writes: &mut [SidecarWrite]) -> io::Result<()> {
    fn write_chunk(chunk: &mut [SidecarWrite]) -> io::Result<()> {
        for SidecarWrite {
            path,
            keyed,
            created,
        } in chunk
        {
            let file = File::create_new(path)?;
            *created = true;
            let mut writer = io::BufWriter::with_capacity(64 * 1024, file);
            serde_json::to_writer(&mut writer, &encode_sidecar(keyed))?;
            writer.flush()?;
            keyed.clear();
        }
        Ok(())
    }
    if writes.len() <= 1 {
        return write_chunk(writes);
    }
    let threads = std::thread::available_parallelism()
        .map_or(1, std::num::NonZeroUsize::get)
        .min(MAX_SCAN_THREADS)
        .min(writes.len());
    let chunk_size = writes.len().div_ceil(threads);
    std::thread::scope(|scope| {
        let handles: Vec<_> = writes
            .chunks_mut(chunk_size)
            .map(|chunk| scope.spawn(move || write_chunk(chunk)))
            .collect();
        for handle in handles {
            handle
                .join()
                .map_err(|_| io::Error::other("sidecar worker failed"))??;
        }
        Ok(())
    })
}

fn prune_sidecars(directory: &Path, expected: &BTreeSet<String>) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.strip_suffix(".json").is_some_and(|stem| {
            stem.len() == 16 && stem.bytes().all(|byte| byte.is_ascii_hexdigit())
        }) && !expected.contains(name)
        {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn sidecar_dir(cache_path: &Path) -> Option<PathBuf> {
    let file_name = cache_path.file_name()?.to_str()?;
    Some(cache_path.with_file_name(format!("{file_name}.keyed")))
}

fn sidecar_file_name(entry: &CachedFile) -> String {
    format!("{:016x}.json", entry.sidecar_id)
}

fn sidecar_path(cache_path: &Path, entry: &CachedFile) -> Option<PathBuf> {
    Some(sidecar_dir(cache_path)?.join(sidecar_file_name(entry)))
}

/// Load a cache entry's contributions, aligned with `entry.seen_keys`.
fn load_sidecar(cache_path: &Path, entry: &CachedFile) -> Option<Vec<KeyedRecord>> {
    let path = sidecar_path(cache_path, entry)?;
    let bytes = fs::read(path).ok()?;
    let sidecar = serde_json::from_slice::<KeyedSidecar>(&bytes).ok()?;
    if sidecar.version != KEYED_SIDECAR_VERSION {
        return None;
    }
    let keys = entry.seen_keys.iter().len();
    if sidecar.keyed.len() != keys {
        return None;
    }
    let mut records = Vec::with_capacity(sidecar.keyed.len());
    for values in &sidecar.keyed {
        let model = sidecar.models.get(values[0] as usize)?;
        records.push(KeyedRecord {
            model: model.clone(),
            tokens: TokenTotals {
                input: values[1],
                output: values[2],
                cache_read: values[3],
                cache_write: values[4],
            },
        });
    }
    Some(records)
}

fn plan_kind(file: &FileInfo, cached: Option<&CachedFile>, request: &ScanRequest) -> PlanKind {
    let Some(cached) = cached else {
        return PlanKind::Scan;
    };

    if cached.size == file.size && (cached.mtime_ms - file.mtime_ms).abs() < 0.001 {
        return match window_state(cached, request) {
            WindowState::Valid => {
                // A valid window reuses the lifetime totals, so the keyed
                // sidecar must exist in case an earlier key collides.
                let sidecar_exists = request
                    .cache_path
                    .as_deref()
                    .and_then(|path| sidecar_path(Path::new(path), cached))
                    .is_some_and(|path| path.is_file());
                if sidecar_exists {
                    PlanKind::Cached
                } else {
                    PlanKind::Scan
                }
            }
            WindowState::Expired => PlanKind::Expired,
            WindowState::Invalid => PlanKind::Scan,
        };
    }
    PlanKind::Scan
}

fn run_tasks(plans: &mut [FilePlan], request: &ScanRequest) -> io::Result<()> {
    let mut tasks: Vec<_> = plans
        .iter_mut()
        .filter(|plan| plan.kind == PlanKind::Scan)
        .collect();
    if tasks.is_empty() {
        return Ok(());
    }
    let threads = std::thread::available_parallelism()
        .map_or(1, std::num::NonZeroUsize::get)
        .min(MAX_SCAN_THREADS)
        .min(tasks.len());
    // Workers take the largest remaining file, so a few huge logs cannot leave
    // one worker busy while the others are idle.
    tasks.sort_by_key(|plan| std::cmp::Reverse(plan.file.size));
    let queue = Mutex::new(tasks.into_iter());
    let work = || -> io::Result<()> {
        loop {
            let next = queue.lock().unwrap_or_else(PoisonError::into_inner).next();
            let Some(plan) = next else {
                return Ok(());
            };
            plan.result = Some(Box::new(process_scan_task(
                &plan.file,
                plan.cached.take(),
                request,
            )?));
        }
    };
    if threads == 1 {
        return work();
    }
    std::thread::scope(|scope| {
        let handles: Vec<_> = (0..threads).map(|_| scope.spawn(work)).collect();
        for handle in handles {
            handle
                .join()
                .map_err(|_| io::Error::other("scan worker failed"))??;
        }
        Ok(())
    })
}

fn process_scan_task(
    file: &FileInfo,
    cached: Option<CachedFile>,
    request: &ScanRequest,
) -> io::Result<FileResult> {
    if let Some(cached) = cached {
        let window = window_state(&cached, request);
        let can_append = cached.size < file.size
            && cached.offset <= file.size
            && window == WindowState::Valid
            && file_prefix_hash(&file.path, cached.size)
                .is_some_and(|hash| hash == cached.prefix_hash);
        if can_append {
            return append_file(file, cached, request);
        }
    }
    rescan_file(file, request)
}

fn rescan_file(file: &FileInfo, request: &ScanRequest) -> io::Result<FileResult> {
    let lifetime = FileAccumulator::default();
    read_file_from(file, lifetime, request)
}

fn append_file(
    file: &FileInfo,
    cached: CachedFile,
    request: &ScanRequest,
) -> io::Result<FileResult> {
    let Some(cached_keyed) = request
        .cache_path
        .as_deref()
        .and_then(|cache_path| load_sidecar(Path::new(cache_path), &cached))
        .and_then(|records| {
            let keys = cached.seen_keys.iter();
            (keys.len() == records.len()).then(|| {
                keys.map(str::to_owned)
                    .zip(records)
                    .collect::<BTreeMap<_, _>>()
            })
        })
    else {
        return rescan_file(file, request);
    };
    let lifetime = FileAccumulator {
        lifetime: RecordTotals {
            per_model_tokens: cached.per_model_tokens,
            keyed: cached_keyed,
        },
        window: None,
        has_untimed: cached.has_untimed,
        min_ts_ms: cached.min_ts_ms,
        max_ts_ms: cached.max_ts_ms,
        offset: cached.offset,
        bytes_read: 0,
    };
    // The cached records are all inside the valid window, so the two totals
    // remain shared until an out-of-window record is encountered.
    read_file_from(file, lifetime, request)
}

// Read exactly the stat snapshot. A concurrent append belongs to the next
// scan. A short read or read failure must never publish a partial cache.
fn read_file_from(
    info: &FileInfo,
    mut accumulator: FileAccumulator,
    request: &ScanRequest,
) -> io::Result<FileResult> {
    let mut file = File::open(&info.path)?;
    file.seek(SeekFrom::Start(accumulator.offset))?;
    let remaining = info.size - accumulator.offset;
    let capacity = remaining.min(READ_BUFFER_BYTES) as usize;
    let mut reader = BufReader::with_capacity(capacity, file).take(remaining);
    let parser = fields::RecordParser::new(&request.field_spec);
    let mut line = Vec::new();
    while reader.limit() > 0 {
        line.clear();
        // Keep a single corrupt line from consuming the entire log's size
        // per worker. There is no cap on the number of records or file size.
        const MAX_LINE_BYTES: u64 = 16 * 1024 * 1024;
        let before = reader.limit();
        // Most lines sit whole in the read buffer and are parsed in place.
        let buffer = reader.fill_buf()?;
        let buffered = memchr::memchr(b'\n', buffer)
            .map(|newline| (newline + 1, parser.parse_line(&buffer[..=newline])));
        let read = match &buffered {
            Some((length, _)) => {
                reader.consume(*length);
                *length
            }
            None => (&mut reader)
                .take(MAX_LINE_BYTES)
                .read_until(b'\n', &mut line)?,
        };
        let record = if let Some((_, record)) = buffered {
            accumulator.bytes_read += read as u64;
            accumulator.offset += read as u64;
            record
        } else if line.last() != Some(&b'\n') && read as u64 == MAX_LINE_BYTES {
            line = Vec::new();
            // Consume the remainder without retaining the line. An incomplete
            // tail is retried at the same offset on the next scan.
            let mut length = before - reader.limit();
            let complete = loop {
                let buffer = reader.fill_buf()?;
                if buffer.is_empty() {
                    if reader.limit() != 0 {
                        return Err(io::Error::new(
                            io::ErrorKind::UnexpectedEof,
                            "usage log truncated during scan",
                        ));
                    }
                    break false;
                }
                let newline = buffer.iter().position(|byte| *byte == b'\n');
                let consumed = newline.map_or(buffer.len(), |index| index + 1);
                length += consumed as u64;
                reader.consume(consumed);
                if newline.is_some() {
                    break true;
                }
            };
            if !complete {
                break;
            }
            // Seek on the same handle so rotation cannot splice in a new log.
            let file = reader.get_mut();
            file.seek(SeekFrom::Start(accumulator.offset))?;
            let mut stream = file.take(length);
            let parsed = parser.parse_stream(&mut stream);
            if let Err(error) = &parsed
                && error.is_io()
            {
                return Err(io::Error::other(error.to_string()));
            }
            io::copy(&mut stream, &mut io::sink())?;
            if stream.limit() != 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "usage log truncated during scan",
                ));
            }
            accumulator.bytes_read += length;
            accumulator.offset += length;
            parsed.ok().flatten()
        } else {
            if line.last() != Some(&b'\n') {
                if reader.limit() != 0 {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "usage log truncated during scan",
                    ));
                }
                break;
            }
            accumulator.bytes_read += read as u64;
            accumulator.offset += read as u64;
            parser.parse_line(&line)
        };
        let Some(record) = record else {
            continue;
        };
        let in_window = match record.timestamp_ms {
            Some(timestamp) => {
                accumulator.min_ts_ms = Some(
                    accumulator
                        .min_ts_ms
                        .map_or(timestamp, |current| current.min(timestamp)),
                );
                accumulator.max_ts_ms = Some(
                    accumulator
                        .max_ts_ms
                        .map_or(timestamp, |current| current.max(timestamp)),
                );
                timestamp >= request.since_ms && timestamp <= request.now_ms
            }
            None => {
                accumulator.has_untimed = true;
                true
            }
        };

        if !in_window && accumulator.window.is_none() {
            accumulator.window = Some(accumulator.lifetime.clone());
        }
        if in_window && let Some(window) = &mut accumulator.window {
            window.add(record.clone());
        }
        accumulator.lifetime.add(record);
    }
    let bytes_read = accumulator.bytes_read;
    let window = accumulator.window.take();
    let (entry, entry_keyed) = entry_from_accumulator(info, accumulator);
    Ok(FileResult {
        entry,
        entry_keyed,
        window,
        bytes_read,
    })
}

fn entry_from_accumulator(
    file: &FileInfo,
    accumulator: FileAccumulator,
) -> (CachedFile, BTreeMap<String, KeyedRecord>) {
    let seen_keys = accumulator
        .lifetime
        .keyed
        .keys()
        .map(String::as_str)
        .collect();
    let entry = CachedFile {
        path: path_text(&file.path),
        mtime_ms: file.mtime_ms,
        size: file.size,
        offset: accumulator.offset,
        per_model_tokens: accumulator.lifetime.per_model_tokens,
        seen_keys,
        sidecar_id: RandomState::new().hash_one(&file.path),
        has_untimed: accumulator.has_untimed,
        min_ts_ms: accumulator.min_ts_ms,
        max_ts_ms: accumulator.max_ts_ms,
        prefix_hash: file_prefix_hash(&file.path, file.size).unwrap_or_default(),
    };
    (entry, accumulator.lifetime.keyed)
}

fn encode_sidecar(keyed: &BTreeMap<String, KeyedRecord>) -> KeyedSidecar {
    let mut models = Vec::new();
    let mut model_indices = std::collections::HashMap::new();
    let mut entries = Vec::with_capacity(keyed.len());
    for record in keyed.values() {
        let index = *model_indices
            .entry(record.model.as_str())
            .or_insert_with(|| {
                models.push(record.model.clone());
                (models.len() - 1) as u64
            });
        entries.push([
            index,
            record.tokens.input,
            record.tokens.output,
            record.tokens.cache_read,
            record.tokens.cache_write,
        ]);
    }
    KeyedSidecar {
        version: KEYED_SIDECAR_VERSION,
        models,
        keyed: entries,
    }
}

/// Merge a cached entry whose whole file lies inside the request window.
///
/// Cached totals cover every record in the file. Its sidecar supplies per-key
/// contributions, but it is read only when one of those keys collides with an
/// earlier file, so an unchanged warm scan does no sidecar I/O. `Err` means the
/// entry cannot be trusted and the caller must rescan it; errors leave
/// both the target and `seen` unchanged.
fn merge_cached_entry<'a>(
    target: &mut BTreeMap<String, TokenTotals>,
    seen: &mut HashSet<&'a str>,
    entry: &'a CachedFile,
    cache_path: &Path,
) -> Result<(), ()> {
    let mut duplicates = Vec::new();
    let mut records = None;
    for (index, key) in entry.seen_keys.iter().enumerate() {
        if !seen.insert(key) {
            if records.is_none() {
                let Some(sidecar) = load_sidecar(cache_path, entry) else {
                    // This is the first collision, so the prefix was entirely new.
                    for inserted in entry.seen_keys.iter().take(index) {
                        seen.remove(inserted);
                    }
                    return Err(());
                };
                records = Some(sidecar);
            }
            duplicates.push(index);
        }
    }

    for (model, tokens) in &entry.per_model_tokens {
        target.entry(model.clone()).or_default().add(tokens);
    }
    if let Some(records) = records {
        for index in duplicates {
            let record = &records[index];
            if let Some(tokens) = target.get_mut(&record.model) {
                tokens.subtract(&record.tokens);
            }
        }
    }
    Ok(())
}

/// Merge one changed file in path order.
///
/// `totals` and `keyed` describe only records inside the request window. A key
/// already owned by an earlier file is suppressed here; the cached entry keeps
/// its full self-deduped totals and keyed sidecar so a later scan can dedup
/// again when the earlier file changes or disappears.
fn merge_changed<'a>(
    target: &mut BTreeMap<String, TokenTotals>,
    seen: &mut HashSet<&'a str>,
    result: &'a FileResult,
) {
    let (totals, keyed) = result.window.as_ref().map_or(
        (&result.entry.per_model_tokens, &result.entry_keyed),
        |window| (&window.per_model_tokens, &window.keyed),
    );
    for (model, tokens) in totals {
        target.entry(model.clone()).or_default().add(tokens);
    }
    for (key, record) in keyed {
        if !seen.insert(key.as_str())
            && let Some(tokens) = target.get_mut(&record.model)
        {
            tokens.subtract(&record.tokens);
        }
    }
}

/// Classify a cached entry against the requested window.
///
/// Cached totals cover every accepted record and the timestamp bounds span all
/// of them. The entry is reusable only when the whole file lies inside the
/// request window; a file entirely outside it contributes nothing. Any other
/// overlap is rescanned to compute windowed totals. All-record bounds keep a
/// cached file with no in-window records from being trusted when the window
/// later shifts or widens over it.
fn window_state(cached: &CachedFile, request: &ScanRequest) -> WindowState {
    match (cached.min_ts_ms, cached.max_ts_ms) {
        (None, None) => WindowState::Valid,
        (Some(_), Some(max)) if max < request.since_ms => {
            if cached.has_untimed {
                WindowState::Invalid
            } else {
                WindowState::Expired
            }
        }
        (Some(min), _) if min > request.now_ms => {
            if cached.has_untimed {
                WindowState::Invalid
            } else {
                WindowState::Expired
            }
        }
        (Some(min), Some(max)) if min >= request.since_ms && max <= request.now_ms => {
            WindowState::Valid
        }
        _ => WindowState::Invalid,
    }
}

fn collect_jsonl(directory: &Path, out: &mut BTreeSet<PathBuf>) {
    let mut pending = vec![directory.to_path_buf()];
    while let Some(directory) = pending.pop() {
        let Ok(entries) = fs::read_dir(directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if file_type.is_dir() {
                pending.push(path);
            } else if file_type.is_file()
                && path.extension().and_then(|extension| extension.to_str()) == Some("jsonl")
            {
                out.insert(path);
            }
        }
    }
}

/// Hash roots and metadata for the recent, sorted inventory. The signature is
/// process-local memo identity rather than persistent cache identity; changing
/// Rust versions restarts the caller and discards its memo.
fn inventory_signature(request: &ScanRequest, files: &[FileInfo]) -> io::Result<String> {
    let mut first = DefaultHasher::new();
    let mut second = DefaultHasher::new();
    "poracode-usage-inventory-v2:first".hash(&mut first);
    "poracode-usage-inventory-v2:second".hash(&mut second);
    let spec = serde_json::to_vec(&request.field_spec)?;
    for hasher in [&mut first, &mut second] {
        request.roots.hash(hasher);
        request.since_ms.hash(hasher);
        request.now_ms.hash(hasher);
        spec.hash(hasher);
    }
    for file in files {
        path_text(&file.path).hash(&mut first);
        file.mtime_ms.to_bits().hash(&mut first);
        file.size.hash(&mut first);
        path_text(&file.path).hash(&mut second);
        file.mtime_ms.to_bits().hash(&mut second);
        file.size.hash(&mut second);
    }
    Ok(format!("{:016x}{:016x}", first.finish(), second.finish()))
}

fn metadata_mtime_ms(metadata: &fs::Metadata) -> f64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

// Sample both ends of the cached snapshot to detect replacement logs that
// share a header but have different records before the cached offset.
fn file_prefix_hash(path: &Path, snapshot_size: u64) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let sample_size = snapshot_size.min(PREFIX_BYTES);
    let mut bytes = vec![0; sample_size as usize];
    file.read_exact(&mut bytes).ok()?;
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    let mut add_bytes = |bytes: &[u8]| {
        for &byte in bytes {
            hash ^= u64::from(byte);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    };
    add_bytes(&bytes);
    if snapshot_size > sample_size {
        file.seek(SeekFrom::Start(snapshot_size - sample_size))
            .ok()?;
        file.read_exact(&mut bytes).ok()?;
        add_bytes(&bytes);
    }
    Some(format!("{hash:016x}"))
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// `--hello` payload, matching the native helper prepare handshake.
#[must_use]
pub fn hello_payload() -> Value {
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    serde_json::json!({
        "helper": "poracode-usage-scanner",
        "helperVersion": env!("CARGO_PKG_VERSION"),
        "protocolVersion": SCANNER_PROTOCOL_VERSION,
        "platform": platform,
        "arch": arch,
    })
}

/// Run the helper CLI with injected IO.
///
/// `--hello` prints the handshake. `--scan` reads one request and prints one
/// response. Bad input returns a non-zero exit code; callers treat the native
/// scanner as unavailable rather than traversing provider logs in TypeScript.
pub fn run<R: Read, W: Write, E: Write>(
    args: &[String],
    stdin: &mut R,
    stdout: &mut W,
    stderr: &mut E,
) -> i32 {
    if args.iter().any(|argument| argument == "--hello") {
        let _ = serde_json::to_writer(&mut *stdout, &hello_payload());
        let _ = stdout.write_all(b"\n");
        return 0;
    }
    if !args.iter().any(|argument| argument == "--scan") {
        let _ = writeln!(stderr, "usage: poracode-usage-scanner --scan|--hello");
        return 2;
    }

    let mut bytes = Vec::new();
    let mut limited = stdin.take(MAX_REQUEST_BYTES.saturating_add(1));
    if limited.read_to_end(&mut bytes).is_err() || bytes.len() as u64 > MAX_REQUEST_BYTES {
        let _ = writeln!(
            stderr,
            "request exceeds {MAX_REQUEST_BYTES} bytes or could not be read"
        );
        return 2;
    }
    let request = match serde_json::from_slice::<ScanRequest>(&bytes) {
        Ok(request) => request,
        Err(error) => {
            let _ = writeln!(stderr, "invalid scan request: {error}");
            return 2;
        }
    };
    let response = match scan(&request) {
        Ok(response) => response,
        Err(_) => {
            let _ = writeln!(stderr, "could not read complete usage logs");
            return 2;
        }
    };
    match serde_json::to_writer(&mut *stdout, &response) {
        Ok(()) => {
            let _ = stdout.write_all(b"\n");
            0
        }
        Err(error) => {
            let _ = writeln!(stderr, "could not write response: {error}");
            2
        }
    }
}

/// Convenience wrapper used by the CLI test.
pub fn run_args(args: Vec<String>) -> i32 {
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    let mut stderr = io::stderr().lock();
    let code = run(&args, &mut stdin, &mut stdout, &mut stderr);
    let _ = stdout.flush();
    code
}
