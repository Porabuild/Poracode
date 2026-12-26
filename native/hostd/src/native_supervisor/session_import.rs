//! Importing existing CLI conversations: bounded discovery, the paged list and
//! the replay of one transcript. What a transcript says is its provider's
//! business (`providers/session_import.rs`).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::detection::providers::configured_agent_instances;
use super::detection_usage::iso_from_ms;
use super::providers::account_support::{ProfileContext, sign_in_support};
use super::providers::session_import::{
    ImportFile, ImportRole, ImportSummary, ImportedTranscript, SessionImportSupport,
    session_import_support,
};

/// The base account of every provider that can import, then each saved profile.
pub(crate) fn import_stores(
    data_root: &Path,
    shared_settings: &Value,
    user_home: &Path,
) -> Vec<ImportStore> {
    let mut stores: Vec<ImportStore> = session_import_support()
        .iter()
        .map(|support| ImportStore {
            agent_kind: support.kind.to_owned(),
            support,
            account_dir: (support.account_dir)(None, user_home),
        })
        .collect();
    for instance in configured_agent_instances(data_root, shared_settings) {
        let Some(support) = session_import_support()
            .iter()
            .find(|support| support.kind == instance.driver)
        else {
            continue;
        };
        let Some(profile_env) =
            sign_in_support(&instance.driver).and_then(|sign_in| sign_in.profile_env)
        else {
            continue;
        };
        let env = profile_env(&ProfileContext {
            data_root,
            instance: &instance,
            wsl: false,
        });
        match env.map(|mut env| env.remove(support.home_env)) {
            Ok(Some(home)) => stores.push(ImportStore {
                agent_kind: instance.kind.clone(),
                support,
                account_dir: (support.account_dir)(Some(Path::new(&home)), user_home),
            }),
            Ok(None) => {}
            Err(error) => eprintln!(
                "[hostd] sessions of profile {} are not listed: {error}",
                instance.kind
            ),
        }
    }
    stores
}

/// One account's conversations, listed under its agent kind.
pub(crate) struct ImportStore {
    pub(crate) agent_kind: String,
    pub(crate) support: &'static SessionImportSupport,
    pub(crate) account_dir: PathBuf,
}

impl ImportStore {
    fn root(&self) -> PathBuf {
        self.account_dir.join(self.support.store)
    }
}

#[derive(Clone, Copy)]
struct ScanLimits {
    /// Transcripts enumerated per scan.
    max_files: usize,
    head_bytes: u64,
    tail_bytes: u64,
    /// Uncached bytes one scan may read; the rest waits for the next scan.
    scan_bytes: u64,
    /// Sessions returned per agent, after filtering.
    page_size: usize,
    cache_entries: usize,
    concurrency: usize,
}

const LIMITS: ScanLimits = ScanLimits {
    max_files: 20_000,
    head_bytes: 256 * 1024,
    tail_bytes: 64 * 1024,
    scan_bytes: 256 * 1024 * 1024,
    page_size: 200,
    cache_entries: 20_000,
    concurrency: 8,
};

const PREVIEW_MAX_CHARS: usize = 200;
const MAX_WALK_DEPTH: usize = 8;
/// One pasted file should not put megabytes into a single chat row.
const MAX_MESSAGE_CHARS: usize = 100_000;

const UNSUPPORTED: &str = "This agent does not support importing sessions.";
const UNKNOWN_TRANSCRIPT: &str = "This transcript is not in the agent's session store.";
const CHANGED_ON_DISK: &str = "This session changed on disk. Refresh the list and try again.";

#[derive(Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    path: PathBuf,
    modified_ms: u128,
    size: u64,
}

#[derive(Clone, PartialEq, Eq)]
struct CachedTitles {
    modified_ms: u128,
    size: u64,
    titles: Arc<HashMap<String, String>>,
}

const MAX_CACHED_TITLE_FILES: usize = 32;

#[derive(Default)]
struct SummaryCache {
    entries: HashMap<CacheKey, Option<ImportSummary>>,
    order: VecDeque<CacheKey>,
    titles: HashMap<PathBuf, CachedTitles>,
}

struct Found {
    store: usize,
    key: CacheKey,
}

struct Listed {
    agent_kind: String,
    cwd: Option<String>,
    title: Option<String>,
    preview: String,
    row: Map<String, Value>,
}

/// A newer request replaced this scan.
struct Superseded;

pub(crate) struct SessionImportScanner {
    limits: ScanLimits,
    generation: AtomicU64,
    cache: Mutex<SummaryCache>,
}

impl Default for SessionImportScanner {
    fn default() -> Self {
        Self::with_limits(LIMITS)
    }
}

impl SessionImportScanner {
    fn with_limits(limits: ScanLimits) -> Self {
        Self {
            limits,
            generation: AtomicU64::new(0),
            cache: Mutex::default(),
        }
    }

    /// Newest-first page of each agent's matching sessions. Each call stops the
    /// one before it; what that one already read stays cached.
    pub(crate) fn list(&self, stores: &[ImportStore], params: &Value) -> Value {
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let current = || self.generation.load(Ordering::SeqCst) == generation;
        self.scan(stores, params, &current)
            .unwrap_or_else(|Superseded| {
                json!({
                    "sessions": [],
                    "facets": { "agentKinds": [], "folders": [] },
                    "truncated": false,
                    "superseded": true,
                })
            })
    }

    fn scan(
        &self,
        stores: &[ImportStore],
        params: &Value,
        current: &(dyn Fn() -> bool + Sync),
    ) -> Result<Value, Superseded> {
        let filter_kind = params["agentKind"].as_str().filter(|kind| !kind.is_empty());
        let filter_cwd = params["cwd"].as_str().filter(|cwd| !cwd.is_empty());
        let needle = params["query"]
            .as_str()
            .map(|query| query.trim().to_lowercase())
            .filter(|query| !query.is_empty());

        // The requested agent's store spends the file and byte budgets first,
        // so another agent's large store cannot hide its conversations.
        let mut order: Vec<usize> = (0..stores.len()).collect();
        order
            .sort_by_key(|&index| filter_kind.is_some_and(|kind| stores[index].agent_kind != kind));
        let (mut files, capped) = self.discover(stores, &order, current)?;
        files.sort_by_key(|file| std::cmp::Reverse(file.key.modified_ms));
        let mut read_order: Vec<usize> = (0..files.len()).collect();
        read_order.sort_by_key(|&index| {
            filter_kind.is_some_and(|kind| stores[files[index].store].agent_kind != kind)
        });
        let (mut summaries, exhausted) =
            self.summarize_all(stores, &files, &read_order, current)?;

        // Newest first, one row per provider session (a store can hold copies).
        let mut seen = HashSet::new();
        let mut titles: BTreeMap<usize, Arc<HashMap<String, String>>> = BTreeMap::new();
        let empty_titles: Arc<HashMap<String, String>> = Arc::default();
        let mut sessions = Vec::new();
        for (index, file) in files.iter().enumerate() {
            let Some(summary) = summaries.remove(&index) else {
                continue;
            };
            let store = &stores[file.store];
            if !seen.insert((
                store.agent_kind.as_str(),
                summary.provider_session_id.clone(),
            )) {
                continue;
            }
            let stored = titles
                .entry(file.store)
                .or_insert_with(|| self.load_titles(store, &empty_titles));
            sessions.push(listed(store, file, summary, stored));
        }
        if !current() {
            return Err(Superseded);
        }

        let by_agent = |session: &Listed| filter_kind.is_none_or(|kind| session.agent_kind == kind);
        let by_folder = |session: &Listed| {
            filter_cwd.is_none_or(|cwd| {
                session
                    .cwd
                    .as_deref()
                    .is_some_and(|own| same_folder(own, cwd))
            })
        };
        let by_query = |session: &Listed| {
            needle.as_deref().is_none_or(|needle| {
                [
                    session.title.as_deref(),
                    Some(session.preview.as_str()),
                    session.cwd.as_deref(),
                ]
                .into_iter()
                .flatten()
                .any(|field| field.to_lowercase().contains(needle))
            })
        };
        let agent_kinds = sorted_unique(
            sessions
                .iter()
                .filter(|session| by_folder(session))
                .map(|session| session.agent_kind.as_str()),
        );
        let folders = sorted_unique(
            sessions
                .iter()
                .filter(|session| by_agent(session))
                .filter_map(|session| session.cwd.as_deref()),
        );

        let mut matched = 0usize;
        let mut per_agent: HashMap<&str, usize> = HashMap::new();
        let mut exists: HashMap<&str, bool> = HashMap::new();
        let mut page = Vec::new();
        for session in sessions
            .iter()
            .filter(|session| by_agent(session) && by_folder(session) && by_query(session))
        {
            matched += 1;
            let count = per_agent.entry(session.agent_kind.as_str()).or_default();
            if *count >= self.limits.page_size {
                continue;
            }
            *count += 1;
            let mut row = session.row.clone();
            let cwd_exists = session
                .cwd
                .as_deref()
                .is_some_and(|cwd| *exists.entry(cwd).or_insert_with(|| Path::new(cwd).exists()));
            row.insert("cwdExists".into(), json!(cwd_exists));
            page.push(Value::Object(row));
        }
        let truncated = capped || exhausted || matched > page.len();
        Ok(json!({
            "sessions": page,
            "facets": { "agentKinds": agent_kinds, "folders": folders },
            "truncated": truncated,
        }))
    }

    fn discover(
        &self,
        stores: &[ImportStore],
        order: &[usize],
        current: &(dyn Fn() -> bool + Sync),
    ) -> Result<(Vec<Found>, bool), Superseded> {
        #[cfg(windows)]
        let mut found = Vec::new();
        #[cfg(not(windows))]
        let mut paths = Vec::new();
        let mut capped = false;
        for &store in order {
            let mut pending = vec![(stores[store].root(), 0)];
            while let Some((dir, depth)) = pending.pop() {
                if !current() {
                    return Err(Superseded);
                }
                let Ok(entries) = fs::read_dir(dir) else {
                    continue;
                };
                // `file_type` does not follow links, so a linked directory never
                // leads discovery outside the store.
                for entry in entries.filter_map(Result::ok) {
                    let Ok(kind) = entry.file_type() else {
                        continue;
                    };
                    if kind.is_dir() && depth < MAX_WALK_DEPTH {
                        pending.push((entry.path(), depth + 1));
                    } else if kind.is_file()
                        && entry
                            .file_name()
                            .to_str()
                            .is_some_and(stores[store].support.accepts)
                    {
                        #[cfg(windows)]
                        let count = found.len();
                        #[cfg(not(windows))]
                        let count = paths.len();
                        if count >= self.limits.max_files {
                            capped = true;
                        } else {
                            // On Windows `DirEntry::metadata` reads size and mtime
                            // directly from the `FindNextFile` entry without a second
                            // kernel handle open.
                            #[cfg(windows)]
                            if let Ok(meta) = entry.metadata() {
                                found.push(Found {
                                    store,
                                    key: CacheKey {
                                        path: entry.path(),
                                        modified_ms: modified_ms(meta.modified().ok()),
                                        size: meta.len(),
                                    },
                                });
                            }
                            #[cfg(not(windows))]
                            paths.push((store, entry.path()));
                        }
                    }
                }
                if capped {
                    break;
                }
            }
        }
        #[cfg(windows)]
        {
            Ok((found, capped))
        }
        #[cfg(not(windows))]
        {
            let files = self.for_each_concurrent(&paths, current, |(store, path)| {
                let meta = fs::metadata(path).ok()?;
                Some(Found {
                    store: *store,
                    key: CacheKey {
                        path: path.clone(),
                        modified_ms: modified_ms(meta.modified().ok()),
                        size: meta.len(),
                    },
                })
            })?;
            Ok((files.into_iter().flatten().collect(), capped))
        }
    }

    fn summarize_all(
        &self,
        stores: &[ImportStore],
        files: &[Found],
        read_order: &[usize],
        current: &(dyn Fn() -> bool + Sync),
    ) -> Result<(HashMap<usize, ImportSummary>, bool), Superseded> {
        // Partition cached vs uncached under a single lock so warm scans spawn
        // zero worker threads and cold scans never contend on the cache mutex.
        let mut results: HashMap<usize, ImportSummary> = HashMap::new();
        let mut uncached: Vec<usize> = Vec::new();
        {
            let cache = self.lock_cache();
            for &index in read_order {
                let file = &files[index];
                match cache.entries.get(&file.key) {
                    Some(Some(summary)) => {
                        results.insert(index, summary.clone());
                    }
                    Some(None) => {}
                    None => uncached.push(index),
                }
            }
        }
        if !current() {
            return Err(Superseded);
        }
        if uncached.is_empty() {
            return Ok((results, false));
        }

        let bytes_read = AtomicU64::new(0);
        let exhausted = AtomicBool::new(false);
        let next = AtomicUsize::new(0);
        let limits = self.limits;
        let worker_count = limits.concurrency.min(uncached.len()).max(1);
        let per_worker = Mutex::new(
            Vec::<Vec<(usize, CacheKey, Option<ImportSummary>)>>::with_capacity(worker_count),
        );
        std::thread::scope(|scope| {
            let work = || {
                let mut local = Vec::new();
                while current() {
                    let pos = next.fetch_add(1, Ordering::SeqCst);
                    let Some(&index) = uncached.get(pos) else {
                        break;
                    };
                    if bytes_read.load(Ordering::SeqCst) >= limits.scan_bytes {
                        exhausted.store(true, Ordering::SeqCst);
                        break;
                    }
                    let file = &files[index];
                    let cost = file.key.size.min(limits.head_bytes + limits.tail_bytes);
                    bytes_read.fetch_add(cost, Ordering::SeqCst);
                    let summary = (stores[file.store].support.summarize)(&ImportFile {
                        path: &file.key.path,
                        size: file.key.size,
                        head_bytes: limits.head_bytes,
                        tail_bytes: limits.tail_bytes,
                    });
                    local.push((index, file.key.clone(), summary));
                }
                if !local.is_empty() {
                    per_worker
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .push(local);
                }
            };
            for _ in 1..worker_count {
                scope.spawn(work);
            }
            work();
        });

        let batches = per_worker
            .into_inner()
            .unwrap_or_else(PoisonError::into_inner);
        {
            let mut cache = self.lock_cache();
            for batch in batches {
                for (index, key, summary) in batch {
                    if let Some(ref found) = summary {
                        results.insert(index, found.clone());
                    }
                    if cache.entries.insert(key.clone(), summary).is_none() {
                        cache.order.push_back(key);
                    }
                }
            }
            while cache.entries.len() > limits.cache_entries {
                let Some(oldest) = cache.order.pop_front() else {
                    break;
                };
                cache.entries.remove(&oldest);
            }
        }
        if !current() {
            return Err(Superseded);
        }
        Ok((results, exhausted.load(Ordering::SeqCst)))
    }

    fn load_titles(
        &self,
        store: &ImportStore,
        empty: &Arc<HashMap<String, String>>,
    ) -> Arc<HashMap<String, String>> {
        let Some(read) = store.support.titles else {
            return Arc::clone(empty);
        };
        let Some(file_name) = store.support.titles_file else {
            return Arc::new(read(&store.account_dir));
        };
        let path = store.account_dir.join(file_name);
        let Ok(meta) = fs::metadata(&path) else {
            return Arc::clone(empty);
        };
        let modified_ms = modified_ms(meta.modified().ok());
        let size = meta.len();
        if let Some(cached) = self.lock_cache().titles.get(&path)
            && cached.modified_ms == modified_ms
            && cached.size == size
        {
            return Arc::clone(&cached.titles);
        }
        let parsed = Arc::new(read(&store.account_dir));
        let mut cache = self.lock_cache();
        if cache.titles.len() >= MAX_CACHED_TITLE_FILES && !cache.titles.contains_key(&path) {
            cache.titles.clear();
        }
        cache.titles.insert(
            path,
            CachedTitles {
                modified_ms,
                size,
                titles: Arc::clone(&parsed),
            },
        );
        parsed
    }

    fn lock_cache(&self) -> std::sync::MutexGuard<'_, SummaryCache> {
        self.cache.lock().unwrap_or_else(PoisonError::into_inner)
    }

    #[cfg(not(windows))]
    /// Runs `run` over `items` on a few threads, keeping the item order.
    fn for_each_concurrent<T: Sync, R: Send>(
        &self,
        items: &[T],
        current: &(dyn Fn() -> bool + Sync),
        run: impl Fn(&T) -> R + Sync,
    ) -> Result<Vec<R>, Superseded> {
        let next = AtomicUsize::new(0);
        let results = Mutex::new(Vec::with_capacity(items.len()));
        std::thread::scope(|scope| {
            let work = || {
                while current() {
                    let index = next.fetch_add(1, Ordering::SeqCst);
                    let Some(item) = items.get(index) else {
                        break;
                    };
                    let result = run(item);
                    results
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .push((index, result));
                }
            };
            for _ in 1..self.limits.concurrency.min(items.len()) {
                scope.spawn(work);
            }
            work();
        });
        if !current() {
            return Err(Superseded);
        }
        let mut results = results.into_inner().unwrap_or_else(PoisonError::into_inner);
        results.sort_by_key(|(index, _)| *index);
        Ok(results.into_iter().map(|(_, result)| result).collect())
    }
}

fn modified_ms(time: Option<SystemTime>) -> u128 {
    time.and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |elapsed| elapsed.as_millis())
}

fn compact_line(text: Option<&str>) -> Option<String> {
    let line = text?.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.is_empty() {
        return None;
    }
    Some(match line.char_indices().nth(PREVIEW_MAX_CHARS) {
        Some((end, _)) => format!("{}…", &line[..end]),
        None => line,
    })
}

fn listed(
    store: &ImportStore,
    file: &Found,
    summary: ImportSummary,
    titles: &HashMap<String, String>,
) -> Listed {
    let id = summary.provider_session_id;
    let title = compact_line(
        titles
            .get(&id)
            .map(String::as_str)
            .or(summary.title.as_deref()),
    );
    let preview = compact_line(summary.preview.as_deref()).unwrap_or_default();
    let mut row = Map::new();
    row.insert("id".into(), json!(format!("{}:{id}", store.agent_kind)));
    row.insert("agentKind".into(), json!(store.agent_kind));
    row.insert("providerSessionId".into(), json!(id));
    row.insert("path".into(), json!(file.key.path.to_string_lossy()));
    let optional = [
        ("cwd", summary.cwd.as_deref()),
        ("startedAt", summary.started_at.as_deref()),
        ("title", title.as_deref()),
        ("model", summary.model.as_deref()),
    ];
    for (key, value) in optional {
        if let Some(value) = value.filter(|value| !value.is_empty()) {
            row.insert(key.into(), json!(value));
        }
    }
    row.insert("updatedAt".into(), json!(iso_from_ms(file.key.modified_ms)));
    row.insert("preview".into(), json!(preview));
    Listed {
        agent_kind: store.agent_kind.clone(),
        cwd: summary.cwd.filter(|cwd| !cwd.is_empty()),
        title,
        preview,
        row,
    }
}

/// `isSameFolderPath`: trailing separators and `\` vs `/` do not matter, and
/// Windows ignores case.
fn same_folder(left: &str, right: &str) -> bool {
    let normalize = |path: &str| {
        let path = path.trim_end_matches(['\\', '/']).replace('\\', "/");
        if cfg!(windows) {
            path.to_lowercase()
        } else {
            path
        }
    };
    normalize(left) == normalize(right)
}

fn sorted_unique<'a>(values: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut values: Vec<String> = values
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(str::to_owned)
        .collect();
    values.sort_by_key(|value| value.to_lowercase());
    values
}

fn inside(root: &Path, path: &Path) -> bool {
    path.strip_prefix(root).is_ok_and(|rest| {
        rest.components().next().is_some()
            && rest
                .components()
                .all(|part| matches!(part, Component::Normal(_)))
    })
}

/// The listed file, only if it is still a transcript inside the agent's store.
fn resolve_transcript(stores: &[&ImportStore], path: &Path) -> Option<PathBuf> {
    let accepts = |store: &ImportStore, path: &Path| {
        path.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(store.support.accepts)
    };
    let store = stores
        .iter()
        .find(|store| accepts(store, path) && inside(&store.root(), path))?;
    let canonical = path.canonicalize().ok()?;
    let root = store.root().canonicalize().ok()?;
    (accepts(store, &canonical) && inside(&root, &canonical) && canonical.is_file())
        .then_some(canonical)
}

fn replay_events(thread_id: &str, transcript: ImportedTranscript) -> (usize, Vec<Value>) {
    let count = transcript.messages.len();
    let mut events = Vec::new();
    for (role, text) in transcript.messages {
        let item_id = format!("import-{}", Uuid::new_v4());
        let text = match text.char_indices().nth(MAX_MESSAGE_CHARS) {
            Some((end, _)) => format!("{}\n\n[…]", &text[..end]),
            None => text,
        };
        if role == ImportRole::User {
            events.push(json!({
                "type": "item.started",
                "threadId": thread_id,
                "itemId": item_id,
                "itemType": "user_message",
                "payload": { "content": [{ "kind": "text", "text": text }] },
            }));
        } else {
            events.push(json!({
                "type": "item.started",
                "threadId": thread_id,
                "itemId": item_id,
                "itemType": "assistant_message",
            }));
            events.push(json!({
                "type": "content.delta",
                "threadId": thread_id,
                "itemId": item_id,
                "stream": "assistant_text",
                "delta": text,
            }));
        }
        events.push(json!({
            "type": "item.completed",
            "threadId": thread_id,
            "itemId": item_id,
        }));
    }
    (count, events)
}

/// The runtime events that replay one listed transcript into a thread.
pub(crate) fn import_events(
    stores: &[ImportStore],
    params: &Value,
) -> Result<(usize, Vec<Value>), String> {
    let field = |key: &str| {
        params[key]
            .as_str()
            .ok_or_else(|| format!("{key} is required"))
    };
    let thread_id = field("threadId")?;
    let agent_kind = field("agentKind")?;
    let path = Path::new(field("path")?);
    let provider_session_id = field("providerSessionId")?;
    let stores: Vec<&ImportStore> = stores
        .iter()
        .filter(|store| store.agent_kind == agent_kind)
        .collect();
    let support = stores.first().ok_or(UNSUPPORTED)?.support;
    let path = path
        .is_absolute()
        .then(|| resolve_transcript(&stores, path))
        .flatten()
        .ok_or(UNKNOWN_TRANSCRIPT)?;
    let transcript = (support.transcript)(&path);
    if transcript.provider_session_id.as_deref() != Some(provider_session_id) {
        return Err(CHANGED_ON_DISK.to_owned());
    }
    Ok(replay_events(thread_id, transcript))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests;
