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
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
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
/// Caps concurrent parser threads so a scan stays bounded on many-core hosts.
const MAX_SCAN_THREADS: usize = 8;
/// First `seen_keys` element marking the lifetime-totals cache layout whose
/// dedup keys are plain strings and whose per-key contributions live in a
/// sidecar. Entries without it come from an older scanner whose totals were
/// already deduped across files, so they are rescanned instead of trusted.
const SEEN_KEYS_MARKER: &str = "\u{0}poracode-usage-scanner-v2";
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

/// Lifetime per-file accumulator over every accepted record, regardless of the
/// request window. The cache stays reusable when the requested window shifts.
#[derive(Debug, Default)]
struct FileAccumulator {
    per_model_tokens: BTreeMap<String, TokenTotals>,
    /// First record seen for each dedup key. Kept per file so cached entries
    /// can be deduped across files again without re-reading them.
    keyed: BTreeMap<String, KeyedRecord>,
    has_untimed: bool,
    /// Min/max timestamp across every accepted timestamped record, not only the
    /// ones inside the current request window.
    min_ts_ms: Option<i64>,
    max_ts_ms: Option<i64>,
    offset: u64,
    bytes_read: u64,
}

/// Records inside the requested window, used for this scan's contribution.
#[derive(Debug, Default)]
struct WindowAccumulator {
    per_model_tokens: BTreeMap<String, TokenTotals>,
    keyed: BTreeMap<String, KeyedRecord>,
}

#[derive(Debug)]
struct FileResult {
    /// Lifetime entry persisted in the cache.
    entry: CachedFile,
    /// Lifetime keyed contributions persisted in the entry's sidecar.
    entry_keyed: BTreeMap<String, KeyedRecord>,
    /// Windowed totals contributed to this scan.
    totals: BTreeMap<String, TokenTotals>,
    /// Windowed unique keyed records for cross-file dedup.
    keyed: BTreeMap<String, KeyedRecord>,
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
/// align with `CachedFile.seen_keys[1..]`; the model name is stored once per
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

#[derive(Debug)]
struct ScanTask {
    index: usize,
    file: FileInfo,
    cached: Option<CachedFile>,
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
}

/// Scan the requested roots and aggregate per-model token totals.
#[must_use]
pub fn scan(request: &ScanRequest) -> ScanResponse {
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

    response.signature = inventory_signature(request, &files);
    if request.previous_signature.as_deref() == Some(response.signature.as_str()) {
        response.unchanged = true;
        return response;
    }
    if request.since_ms > request.now_ms {
        return response;
    }

    let cached_files = request
        .cache_path
        .as_deref()
        .map(Path::new)
        .map(cache::load)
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
        plans.push(FilePlan { file, cached, kind });
    }

    let tasks: Vec<ScanTask> = plans
        .iter()
        .enumerate()
        .filter(|(_, plan)| plan.kind == PlanKind::Scan)
        .map(|(index, plan)| ScanTask {
            index,
            file: plan.file.clone(),
            cached: plan.cached.clone(),
        })
        .collect();
    let mut results = run_tasks(tasks, request);

    let mut next_entries: Vec<CacheEntry> = Vec::with_capacity(plans.len());
    let mut seen = HashSet::new();
    let cache_path = request.cache_path.as_deref().map(Path::new);
    for (index, plan) in plans.into_iter().enumerate() {
        match plan.kind {
            PlanKind::Cached => {
                if let Some(entry) = plan.cached {
                    let merged = cache_path.map_or_else(
                        || Err(()),
                        |cache_path| {
                            merge_cached_entry(
                                &mut response.per_model,
                                &mut seen,
                                &entry,
                                cache_path,
                            )
                        },
                    );
                    if merged.is_ok() {
                        response.files_cached += 1;
                        next_entries.push(CacheEntry {
                            file: entry,
                            keyed: None,
                        });
                    } else {
                        // Defensive: an entry whose keyed sidecar cannot be read
                        // is rescanned rather than trusted.
                        let result = process_scan_task(&plan.file, Some(entry), request);
                        response.files_scanned += 1;
                        response.bytes_read += result.bytes_read;
                        next_entries.push(merge_changed(
                            &mut response.per_model,
                            &mut seen,
                            result,
                        ));
                    }
                }
            }
            PlanKind::Expired => {
                response.files_cached += 1;
                if let Some(entry) = plan.cached {
                    next_entries.push(CacheEntry {
                        file: entry,
                        keyed: None,
                    });
                }
            }
            PlanKind::Scan => {
                let result = results
                    .remove(&index)
                    .unwrap_or_else(|| process_scan_task(&plan.file, plan.cached, request));
                response.files_scanned += 1;
                response.bytes_read += result.bytes_read;
                next_entries.push(merge_changed(&mut response.per_model, &mut seen, result));
            }
        }
    }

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

    if let Some(path) = cache_path {
        save_cache(path, &next_entries);
    }
    response
}

/// Persist the main cache and the per-file keyed sidecars it references.
///
/// Sidecars are written before the main cache so a crash leaves missing (and
/// therefore rescanned) entries rather than stale ones. Only entries rewritten
/// by this scan are written; unchanged entries keep their identity-named
/// sidecar.
fn save_cache(cache_path: &Path, entries: &[CacheEntry]) {
    let directory = sidecar_dir(cache_path);
    let mut expected = BTreeSet::new();
    if let Some(directory) = &directory
        && fs::create_dir_all(directory).is_ok()
    {
        let mut writes: Vec<(PathBuf, &BTreeMap<String, KeyedRecord>)> = Vec::new();
        for entry in entries {
            let Some(file_name) = sidecar_file_name(&entry.file) else {
                continue;
            };
            expected.insert(file_name.clone());
            if let Some(keyed) = &entry.keyed {
                writes.push((directory.join(&file_name), keyed));
            }
        }
        write_sidecars(&writes);
    }

    let cache = cache::CacheFile {
        version: CACHE_VERSION,
        files: entries.iter().map(|entry| entry.file.clone()).collect(),
    };
    cache::save(cache_path, &cache);

    if let Some(directory) = &directory {
        prune_sidecars(directory, &expected);
    }
}

/// Write sidecars concurrently; each file is independent and atomic.
fn write_sidecars(writes: &[(PathBuf, &BTreeMap<String, KeyedRecord>)]) {
    fn write_one(path: &Path, keyed: &BTreeMap<String, KeyedRecord>) {
        let sidecar = encode_sidecar(keyed);
        if write_sidecar(path, &sidecar).is_err() {
            // The next scan sees no sidecar and rescans the file.
            let _ = fs::remove_file(path);
        }
    }
    if writes.len() <= 1 {
        for (path, keyed) in writes {
            write_one(path, keyed);
        }
        return;
    }
    let threads = std::thread::available_parallelism()
        .map_or(1, std::num::NonZeroUsize::get)
        .min(8)
        .min(writes.len());
    let chunk_size = writes.len().div_ceil(threads);
    std::thread::scope(|scope| {
        for chunk in writes.chunks(chunk_size) {
            scope.spawn(move || {
                for (path, keyed) in chunk {
                    write_one(path, keyed);
                }
            });
        }
    });
}

fn write_sidecar(path: &Path, sidecar: &KeyedSidecar) -> Result<(), ()> {
    let bytes = serde_json::to_vec(sidecar).map_err(|_| ())?;
    let file_name = path.file_name().and_then(|name| name.to_str()).ok_or(())?;
    let temporary = path.with_file_name(format!("{file_name}.tmp-{}", std::process::id()));
    fs::write(&temporary, bytes).map_err(|_| ())?;
    if fs::rename(&temporary, path).is_err() {
        // Windows cannot replace an existing destination with rename.
        let _ = fs::remove_file(path);
        if fs::rename(&temporary, path).is_err() {
            let _ = fs::remove_file(&temporary);
            return Err(());
        }
    }
    Ok(())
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
        if !expected.contains(name) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn sidecar_dir(cache_path: &Path) -> Option<PathBuf> {
    let file_name = cache_path.file_name()?.to_str()?;
    Some(cache_path.with_file_name(format!("{file_name}.keyed")))
}

/// Sidecar names include the entry's path, size, and committed offset, so a
/// changed file never reuses a stale contribution list. `mtime_ms` is excluded:
/// JSON double round-trips can perturb its low bits, and a file that changed
/// without growing is already rescanned by `plan_kind`.
fn sidecar_file_name(entry: &CachedFile) -> Option<String> {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    let mut feed = |bytes: &[u8]| {
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    };
    feed(entry.path.as_bytes());
    feed(&[0]);
    feed(&entry.size.to_le_bytes());
    feed(&entry.offset.to_le_bytes());
    Some(format!("{hash:016x}.json"))
}

fn sidecar_path(cache_path: &Path, entry: &CachedFile) -> Option<PathBuf> {
    Some(sidecar_dir(cache_path)?.join(sidecar_file_name(entry)?))
}

/// Load a cache entry's contributions, aligned with `entry.seen_keys[1..]`.
fn load_sidecar(cache_path: &Path, entry: &CachedFile) -> Option<Vec<KeyedRecord>> {
    let path = sidecar_path(cache_path, entry)?;
    let bytes = fs::read(path).ok()?;
    let sidecar = serde_json::from_slice::<KeyedSidecar>(&bytes).ok()?;
    if sidecar.version != KEYED_SIDECAR_VERSION {
        return None;
    }
    let keys = entry.seen_keys.len().checked_sub(1)?;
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
    // Entries from the older scanner layout store cross-file-deduped,
    // window-filtered totals and plain keys; they cannot be reused safely.
    if !cache_entry_is_current(cached) {
        return PlanKind::Scan;
    }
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

fn run_tasks(tasks: Vec<ScanTask>, request: &ScanRequest) -> BTreeMap<usize, FileResult> {
    let mut results = BTreeMap::new();
    if tasks.is_empty() {
        return results;
    }
    let threads = std::thread::available_parallelism()
        .map_or(1, std::num::NonZeroUsize::get)
        .min(MAX_SCAN_THREADS)
        .min(tasks.len());
    if threads <= 1 {
        for task in tasks {
            results.insert(
                task.index,
                process_scan_task(&task.file, task.cached, request),
            );
        }
        return results;
    }

    let chunk_size = tasks.len().div_ceil(threads);
    let collected: Vec<Vec<(usize, FileResult)>> = std::thread::scope(|scope| {
        let handles: Vec<_> = tasks
            .chunks(chunk_size)
            .map(|chunk| {
                scope.spawn(move || {
                    chunk
                        .iter()
                        .map(|task| {
                            (
                                task.index,
                                process_scan_task(&task.file, task.cached.clone(), request),
                            )
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        let mut collected = Vec::with_capacity(handles.len());
        for handle in handles {
            if let Ok(values) = handle.join() {
                collected.push(values);
            }
        }
        collected
    });
    for values in collected {
        for (index, result) in values {
            results.insert(index, result);
        }
    }
    results
}

fn process_scan_task(
    file: &FileInfo,
    cached: Option<CachedFile>,
    request: &ScanRequest,
) -> FileResult {
    if let Some(cached) = cached {
        let window = window_state(&cached, request);
        let can_append = cached.size < file.size
            && cached.offset <= file.size
            && window == WindowState::Valid
            && file_prefix_hash(&file.path, cached.size.min(PREFIX_BYTES))
                .is_some_and(|hash| hash == cached.prefix_hash);
        if can_append {
            return append_file(file, cached, request);
        }
    }
    rescan_file(file, request)
}

fn rescan_file(file: &FileInfo, request: &ScanRequest) -> FileResult {
    let mut lifetime = FileAccumulator::default();
    let mut window = WindowAccumulator::default();
    if read_file(&file.path, &mut lifetime, &mut window, request).is_none() {
        // The file disappeared between stat and open; return an empty entry so
        // the totals never include stale data.
        return FileResult {
            entry: empty_entry(file),
            entry_keyed: BTreeMap::new(),
            totals: BTreeMap::new(),
            keyed: BTreeMap::new(),
            bytes_read: 0,
        };
    }
    let bytes_read = lifetime.bytes_read;
    let (entry, entry_keyed) = entry_from_accumulator(file, lifetime);
    FileResult {
        entry,
        entry_keyed,
        totals: window.per_model_tokens,
        keyed: window.keyed,
        bytes_read,
    }
}

fn append_file(file: &FileInfo, cached: CachedFile, request: &ScanRequest) -> FileResult {
    let Some(cached_keyed) = request
        .cache_path
        .as_deref()
        .and_then(|cache_path| load_sidecar(Path::new(cache_path), &cached))
        .and_then(|records| {
            let keys = cached.seen_keys.get(1..)?;
            (keys.len() == records.len()).then(|| {
                keys.iter()
                    .cloned()
                    .zip(records)
                    .collect::<BTreeMap<_, _>>()
            })
        })
    else {
        return rescan_file(file, request);
    };
    let mut lifetime = FileAccumulator {
        per_model_tokens: cached.per_model_tokens.clone(),
        keyed: cached_keyed.clone(),
        has_untimed: cached.has_untimed,
        min_ts_ms: cached.min_ts_ms,
        max_ts_ms: cached.max_ts_ms,
        offset: cached.offset,
        bytes_read: 0,
    };
    // Seed the window accumulator with the cached keys: every cached record is
    // inside the valid window, so appended duplicates are self-deduped, and the
    // response can suppress keys already owned by earlier files.
    let mut window = WindowAccumulator {
        per_model_tokens: BTreeMap::new(),
        keyed: cached_keyed,
    };
    if read_file_from(
        &file.path,
        cached.offset,
        &mut lifetime,
        &mut window,
        request,
    )
    .is_none()
    {
        return rescan_file(file, request);
    }
    let bytes_read = lifetime.bytes_read;
    // The cached window state was valid, so every cached record belongs to the
    // requested window; only the appended bytes need window filtering.
    let mut totals = cached.per_model_tokens;
    for (model, tokens) in window.per_model_tokens {
        totals.entry(model).or_default().add(&tokens);
    }
    let (entry, entry_keyed) = entry_from_accumulator(file, lifetime);
    FileResult {
        entry,
        entry_keyed,
        totals,
        keyed: window.keyed,
        bytes_read,
    }
}

/// Read from the start. Returns the base offset used (always `0`).
fn read_file(
    path: &Path,
    accumulator: &mut FileAccumulator,
    window: &mut WindowAccumulator,
    request: &ScanRequest,
) -> Option<u64> {
    read_file_from(path, 0, accumulator, window, request)
}

/// Read complete lines from `offset`. Returns the offset the read started at.
///
/// Every accepted record updates the lifetime accumulator (the cache) and the
/// file's all-record timestamp range. Only records inside the request window
/// update the window accumulator used for this scan's totals.
fn read_file_from(
    path: &Path,
    offset: u64,
    accumulator: &mut FileAccumulator,
    window: &mut WindowAccumulator,
    request: &ScanRequest,
) -> Option<u64> {
    let mut file = File::open(path).ok()?;
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    loop {
        line.clear();
        let read = match reader.read_until(b'\n', &mut line) {
            Ok(0) => break,
            Ok(read) => read,
            Err(_) => break,
        };
        // A trailing fragment without its newline belongs to the next scan:
        // the writer may still be appending it.
        if line.last() != Some(&b'\n') {
            break;
        }
        accumulator.bytes_read += read as u64;
        accumulator.offset += read as u64;
        let Ok(text) = std::str::from_utf8(&line) else {
            continue;
        };
        let text = text.trim();
        if text.is_empty() || !text.starts_with('{') {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(text) else {
            continue;
        };
        let Some(record) = fields::parse_record(&value, &request.field_spec) else {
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

        let new_lifetime_record = match &record.dedup_key {
            Some(key) if accumulator.keyed.contains_key(key) => false,
            Some(key) => {
                accumulator.keyed.insert(
                    key.clone(),
                    KeyedRecord {
                        model: record.model.clone(),
                        tokens: record.tokens,
                    },
                );
                true
            }
            None => true,
        };
        if new_lifetime_record {
            accumulator
                .per_model_tokens
                .entry(record.model.clone())
                .or_default()
                .add(&record.tokens);
        }

        if in_window {
            let new_window_record = match &record.dedup_key {
                Some(key) if window.keyed.contains_key(key) => false,
                Some(key) => {
                    window.keyed.insert(
                        key.clone(),
                        KeyedRecord {
                            model: record.model.clone(),
                            tokens: record.tokens,
                        },
                    );
                    true
                }
                None => true,
            };
            if new_window_record {
                window
                    .per_model_tokens
                    .entry(record.model)
                    .or_default()
                    .add(&record.tokens);
            }
        }
    }
    Some(offset)
}

fn entry_from_accumulator(
    file: &FileInfo,
    accumulator: FileAccumulator,
) -> (CachedFile, BTreeMap<String, KeyedRecord>) {
    let seen_keys = encode_seen_keys(&accumulator.keyed);
    let entry = CachedFile {
        path: path_text(&file.path),
        mtime_ms: file.mtime_ms,
        size: file.size,
        offset: accumulator.offset,
        per_model_tokens: accumulator.per_model_tokens,
        seen_keys,
        has_untimed: accumulator.has_untimed,
        min_ts_ms: accumulator.min_ts_ms,
        max_ts_ms: accumulator.max_ts_ms,
        prefix_hash: file_prefix_hash(&file.path, file.size.min(PREFIX_BYTES)).unwrap_or_default(),
    };
    (entry, accumulator.keyed)
}

fn empty_entry(file: &FileInfo) -> CachedFile {
    CachedFile {
        path: path_text(&file.path),
        mtime_ms: file.mtime_ms,
        size: file.size,
        offset: 0,
        per_model_tokens: BTreeMap::new(),
        seen_keys: encode_seen_keys(&BTreeMap::new()),
        has_untimed: false,
        min_ts_ms: None,
        max_ts_ms: None,
        prefix_hash: String::new(),
    }
}

fn encode_sidecar(keyed: &BTreeMap<String, KeyedRecord>) -> KeyedSidecar {
    let mut models = Vec::new();
    let mut model_indices = std::collections::HashMap::new();
    let mut entries = Vec::with_capacity(keyed.len());
    for record in keyed.values() {
        let index = *model_indices
            .entry(record.model.clone())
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

/// The main cache keeps only the dedup keys, so membership stays cheap.
fn encode_seen_keys(keyed: &BTreeMap<String, KeyedRecord>) -> Vec<String> {
    let mut seen = Vec::with_capacity(keyed.len() + 1);
    seen.push(SEEN_KEYS_MARKER.to_owned());
    seen.extend(keyed.keys().cloned());
    seen
}

/// Cheap structural check for a cache entry written by this scanner. The full
/// entry is validated transactionally in `merge_cached_entry`, so this only
/// checks the layout marker.
fn cache_entry_is_current(entry: &CachedFile) -> bool {
    entry
        .seen_keys
        .first()
        .is_some_and(|marker| marker == SEEN_KEYS_MARKER)
}

/// Merge a cached entry whose whole file lies inside the request window.
///
/// Cached totals cover every record in the file. Its sidecar supplies per-key
/// contributions, but it is read only when one of those keys collides with an
/// earlier file, so an unchanged warm scan does no sidecar I/O. `Err` means the
/// entry cannot be trusted and the caller must rescan it; errors are detected
/// before the target or `seen` is modified.
fn merge_cached_entry(
    target: &mut BTreeMap<String, TokenTotals>,
    seen: &mut HashSet<String>,
    entry: &CachedFile,
    cache_path: &Path,
) -> Result<(), ()> {
    let (marker, keys) = entry.seen_keys.split_first().ok_or(())?;
    if marker != SEEN_KEYS_MARKER {
        return Err(());
    }
    let collisions: Vec<usize> = keys
        .iter()
        .enumerate()
        .filter(|(_, key)| seen.contains(key.as_str()))
        .map(|(index, _)| index)
        .collect();
    let duplicates = if collisions.is_empty() {
        Vec::new()
    } else {
        let records = load_sidecar(cache_path, entry).ok_or(())?;
        let mut duplicates = Vec::with_capacity(collisions.len());
        for index in collisions {
            duplicates.push(records.get(index).ok_or(())?.clone());
        }
        duplicates
    };

    for (model, tokens) in &entry.per_model_tokens {
        target.entry(model.clone()).or_default().add(tokens);
    }
    for record in duplicates {
        if let Some(tokens) = target.get_mut(&record.model) {
            tokens.subtract(&record.tokens);
        }
    }
    seen.extend(keys.iter().cloned());
    Ok(())
}

/// Merge one changed file in path order and return its lifetime cache entry.
///
/// `totals` and `keyed` describe only records inside the request window. A key
/// already owned by an earlier file is suppressed here; the cached entry keeps
/// its full self-deduped totals and keyed sidecar so a later scan can dedup
/// again when the earlier file changes or disappears.
fn merge_changed(
    target: &mut BTreeMap<String, TokenTotals>,
    seen: &mut HashSet<String>,
    result: FileResult,
) -> CacheEntry {
    for (model, tokens) in &result.totals {
        target.entry(model.clone()).or_default().add(tokens);
    }
    for (key, record) in &result.keyed {
        if seen.contains(key)
            && let Some(tokens) = target.get_mut(&record.model)
        {
            tokens.subtract(&record.tokens);
        }
    }
    seen.extend(result.keyed.keys().cloned());
    CacheEntry {
        file: result.entry,
        keyed: Some(result.entry_keyed),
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
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if file_type.is_dir() {
            collect_jsonl(&path, out);
        } else if file_type.is_file()
            && path.extension().and_then(|extension| extension.to_str()) == Some("jsonl")
        {
            out.insert(path);
        }
    }
}

/// Hash roots and metadata for the recent, sorted inventory. The signature is
/// process-local memo identity rather than persistent cache identity; changing
/// Rust versions restarts the caller and discards its memo.
fn inventory_signature(request: &ScanRequest, files: &[FileInfo]) -> String {
    let mut first = DefaultHasher::new();
    let mut second = DefaultHasher::new();
    "poracode-usage-inventory-v2:first".hash(&mut first);
    "poracode-usage-inventory-v2:second".hash(&mut second);
    request.roots.hash(&mut first);
    request.roots.hash(&mut second);
    for file in files {
        path_text(&file.path).hash(&mut first);
        file.mtime_ms.to_bits().hash(&mut first);
        file.size.hash(&mut first);
        path_text(&file.path).hash(&mut second);
        file.mtime_ms.to_bits().hash(&mut second);
        file.size.hash(&mut second);
    }
    format!("{:016x}{:016x}", first.finish(), second.finish())
}

fn metadata_mtime_ms(metadata: &fs::Metadata) -> f64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn file_prefix_hash(path: &Path, max_bytes: u64) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut reader = file.take(max_bytes);
    let mut bytes = Vec::new();
    reader.read_to_end(&mut bytes).ok()?;
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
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
    let response = scan(&request);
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
