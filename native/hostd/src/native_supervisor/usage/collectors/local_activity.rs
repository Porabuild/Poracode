//! Measured activity in the default CLI's retained journals. These are host
//! totals across recorded sessions, never a billing period or remaining quota.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::SystemTime;

use super::CollectorContext;
use serde_json::{Value, json};

const MAX_LINE: u64 = 4 * 1024 * 1024;
const MAX_BYTES: u64 = 128 * 1024 * 1024;
const MAX_ENTRIES: usize = 30_000;
const READ_BUFFER_BYTES: usize = 64 * 1024;
const MAX_CACHED_ROOTS: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileStamp {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    unix_identity: (u64, u64, i64, i64),
}

#[derive(Clone)]
struct CachedActivity {
    fingerprint: Vec<FileStamp>,
    value: Option<Value>,
}

static ACTIVITY_CACHE: LazyLock<Mutex<HashMap<(Journal, PathBuf), CachedActivity>>> =
    LazyLock::new(Mutex::default);

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Journal {
    Qwen,
    Qoder,
    Kimi,
}

fn resolve_source(ctx: &CollectorContext) -> Option<(Journal, PathBuf)> {
    if ctx.isolated_home {
        return None;
    }
    let (source, root, overrides): (_, _, &[&str]) = match ctx.provider_id.as_str() {
        "qwen" => (Journal::Qwen, ".qwen", &["QWEN_HOME", "QWEN_CODE_HOME"]),
        "qoder" => (Journal::Qoder, ".qoder", &["QODER_HOME"]),
        "kimi" => (
            Journal::Kimi,
            ".kimi-code",
            &["KIMI_CODE_HOME", "KIMI_HOME"],
        ),
        _ => return None,
    };
    if overrides.iter().any(|key| ctx.env_var(key).is_some()) {
        return None;
    }
    Some((source, ctx.home_dir()?.join(root)))
}

#[cfg(test)]
pub(in crate::native_supervisor::usage) fn read(ctx: &CollectorContext) -> Option<Value> {
    let (source, root) = resolve_source(ctx)?;
    source.scan(&root)
}

fn insert_cache(key: (Journal, PathBuf), fingerprint: Vec<FileStamp>, value: Option<Value>) {
    if let Ok(mut cache) = ACTIVITY_CACHE.lock() {
        if cache.len() >= MAX_CACHED_ROOTS && !cache.contains_key(&key) {
            cache.clear();
        }
        cache.insert(key, CachedActivity { fingerprint, value });
    }
}

fn invalidate_cache(key: &(Journal, PathBuf)) {
    if let Ok(mut cache) = ACTIVITY_CACHE.lock() {
        cache.remove(key);
    }
}

/// Read local activity using a stat-only metadata fingerprint so periodic
/// background refreshes pick up newly written journal records without opening
/// or re-parsing unchanged files.
pub(in crate::native_supervisor::usage) fn read_cached(
    ctx: &CollectorContext,
    force: bool,
    prev: Option<&Value>,
) -> Option<Value> {
    let (source, root) = resolve_source(ctx)?;
    let Some(fingerprint) = source.fingerprint(&root) else {
        return if force { None } else { prev.cloned() };
    };
    let key = (source, root);
    if !force
        && let Ok(cache) = ACTIVITY_CACHE.lock()
        && let Some(cached) = cache.get(&key)
        && cached.fingerprint == fingerprint
    {
        return cached.value.clone();
    }
    if fingerprint.is_empty() {
        insert_cache(key, fingerprint, None);
        return None;
    }
    let scanned = source.scan_stamps(&fingerprint);
    // Keep previous activity if a background scan hit a transient mid-write
    // torn line, and drop the stale cache entry so a subsequent equal-length
    // write within the same filesystem timestamp tick still triggers a re-scan.
    if scanned.is_none() && !force && prev.is_some() {
        invalidate_cache(&key);
        return prev.cloned();
    }
    insert_cache(key, fingerprint, scanned.clone());
    scanned
}

#[derive(Default)]
struct Totals {
    ids: HashSet<String>,
    tokens: u64,
    credits: f64,
    records: usize,
    bytes: u64,
}

impl Journal {
    fn pattern(self) -> &'static [&'static str] {
        match self {
            Self::Qwen => &["usage", "token-usage-*.jsonl"],
            Self::Qoder => &["projects", "*", "*.jsonl"],
            Self::Kimi => &["sessions", "*", "session_*", "agents", "*", "wire.jsonl"],
        }
    }

    fn fingerprint(self, root: &Path) -> Option<Vec<FileStamp>> {
        match fs::symlink_metadata(root) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return None,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Some(Vec::new()),
            Err(_) => return None,
        }
        let mut entries = 0usize;
        let mut bytes = 0u64;
        let mut stamps = Vec::new();
        self.visit_fingerprint(root, self.pattern(), &mut entries, &mut bytes, &mut stamps)?;
        stamps.sort_by(|a, b| a.path.cmp(&b.path));
        Some(stamps)
    }

    fn visit_fingerprint(
        self,
        dir: &Path,
        pattern: &[&str],
        entries: &mut usize,
        bytes: &mut u64,
        stamps: &mut Vec<FileStamp>,
    ) -> Option<()> {
        let (name, rest) = pattern.split_first()?;
        let read_dir = match fs::read_dir(dir) {
            Ok(rd) => rd,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Some(()),
            Err(_) => return None,
        };
        for entry in read_dir {
            *entries += 1;
            if *entries > MAX_ENTRIES {
                return None;
            }
            let entry = entry.ok()?;
            let filename = entry.file_name();
            let filename = filename.to_string_lossy();
            let matches = match name.split_once('*') {
                Some((prefix, suffix)) => {
                    filename.starts_with(prefix) && filename.ends_with(suffix)
                }
                None => filename == *name,
            };
            if !matches {
                continue;
            }
            let kind = entry.file_type().ok()?;
            if rest.is_empty() && kind.is_file() {
                let path = entry.path();
                let meta = fs::symlink_metadata(&path).ok()?;
                if !meta.is_file() {
                    return None;
                }
                *bytes = bytes.checked_add(meta.len())?;
                if *bytes > MAX_BYTES {
                    return None;
                }
                #[cfg(unix)]
                let unix_identity = {
                    use std::os::unix::fs::MetadataExt;
                    (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec())
                };
                stamps.push(FileStamp {
                    path,
                    len: meta.len(),
                    modified: meta.modified().ok(),
                    #[cfg(unix)]
                    unix_identity,
                });
            } else if !rest.is_empty() && kind.is_dir() {
                self.visit_fingerprint(&entry.path(), rest, entries, bytes, stamps)?;
            }
        }
        Some(())
    }

    fn scan_stamps(self, stamps: &[FileStamp]) -> Option<Value> {
        let mut totals = Totals::default();
        for stamp in stamps {
            self.read_file(&stamp.path, &mut totals)?;
        }
        if totals.records == 0 {
            return None;
        }
        Some(match self {
            Self::Qoder => json!({"creditsUsed":totals.credits}),
            _ => json!({"tokens":totals.tokens}),
        })
    }

    #[cfg(test)]
    fn scan(self, root: &Path) -> Option<Value> {
        let stamps = self.fingerprint(root)?;
        self.scan_stamps(&stamps)
    }

    fn read_file(self, path: &Path, totals: &mut Totals) -> Option<()> {
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = options.open(path).ok()?;
        let meta = file.metadata().ok()?;
        totals.bytes = totals.bytes.checked_add(meta.len())?;
        if !meta.is_file() || totals.bytes > MAX_BYTES {
            return None;
        }
        let mut reader = BufReader::with_capacity(READ_BUFFER_BYTES, file.take(meta.len()));
        let mut line = String::new();
        let needle = match self {
            Self::Kimi => r#""usage.record""#,
            Self::Qwen => r#""totalTokens""#,
            Self::Qoder => r#""credits""#,
        };
        loop {
            line.clear();
            let n = (&mut reader).take(MAX_LINE + 1).read_line(&mut line).ok()?;
            if n == 0 {
                break;
            }
            if n as u64 > MAX_LINE {
                return None;
            }
            if !line.contains(needle) {
                continue;
            }
            let row: Value = serde_json::from_str(&line).ok()?;
            self.add(&row, totals)?;
        }
        Some(())
    }

    fn add(self, row: &Value, totals: &mut Totals) -> Option<()> {
        let (id, tokens) = match self {
            Self::Qwen if row["totalTokens"].is_u64() => {
                (Some(row["id"].as_str()?), row["totalTokens"].as_u64()?)
            }
            Self::Qoder if row["type"] == "assistant" => {
                let usage = &row["message"]["usage"];
                let Some(credits) = usage["credits"].as_f64() else {
                    return Some(());
                };
                if credits < 0.0 {
                    return None;
                }
                let id = usage["request_id"].as_str()?.trim();
                if id.is_empty() {
                    return None;
                }
                if totals.ids.insert(id.to_owned()) {
                    totals.credits += credits;
                    if !totals.credits.is_finite() {
                        return None;
                    }
                    totals.records += 1;
                }
                return Some(());
            }
            Self::Kimi if row["type"] == "usage.record" && row["usageScope"] == "turn" => {
                let usage = &row["usage"];
                let count = [
                    "inputOther",
                    "inputCacheRead",
                    "inputCacheCreation",
                    "output",
                ]
                .into_iter()
                .try_fold(0u64, |sum, key| sum.checked_add(usage[key].as_u64()?))?;
                (None, count)
            }
            _ => return Some(()),
        };
        if let Some(id) = id {
            if id.is_empty() {
                return None;
            }
            if !totals.ids.insert(id.to_owned()) {
                return Some(());
            }
        }
        totals.tokens = totals.tokens.checked_add(tokens)?;
        totals.records += 1;
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn records_are_deduplicated_and_session_rollups_excluded()
    -> Result<(), Box<dyn std::error::Error>> {
        for (source, row, expected) in [
            (Journal::Qwen, json!({"id":"a","totalTokens":8}), 8),
            (
                Journal::Qoder,
                json!({"type":"assistant","message":{"usage":{"request_id":"a","credits":2.5}}}),
                0,
            ),
        ] {
            let mut totals = Totals::default();
            for _ in 0..2 {
                source.add(&row, &mut totals).ok_or("invalid record")?;
            }
            assert_eq!(totals.records, 1);
            assert_eq!(totals.tokens, expected);
            if expected == 0 {
                assert_eq!(totals.credits, 2.5);
            }
        }
        let mut totals = Totals::default();
        for scope in ["turn", "session"] {
            Journal::Kimi.add(&json!({"type":"usage.record","usageScope":scope,"usage":{"inputOther":1,"inputCacheRead":2,"inputCacheCreation":3,"output":4}}),&mut totals).ok_or("invalid turn")?;
        }
        assert_eq!(totals.tokens, 10);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn skips_symlinks_and_never_publishes_an_over_budget_subtotal()
    -> Result<(), Box<dyn std::error::Error>> {
        let root = tempfile::tempdir()?;
        let dir = root.path().join("usage");
        fs::create_dir(&dir)?;
        fs::write(root.path().join("outside"), r#"{"id":"a","totalTokens":1}"#)?;
        std::os::unix::fs::symlink(root.path().join("outside"), dir.join("token-usage-a.jsonl"))?;
        assert!(Journal::Qwen.scan(root.path()).is_none());
        fs::write(
            dir.join("token-usage-b.jsonl"),
            r#"{"id":"b","totalTokens":3}"#,
        )?;
        assert_eq!(Journal::Qwen.scan(root.path()), Some(json!({"tokens":3})));
        fs::File::create(dir.join("token-usage-c.jsonl"))?.set_len(MAX_BYTES)?;
        assert!(Journal::Qwen.scan(root.path()).is_none());
        Ok(())
    }

    #[test]
    fn cached_reads_update_when_journals_change_and_retain_on_mid_write_partial_line()
    -> Result<(), Box<dyn std::error::Error>> {
        let home = tempfile::tempdir()?;
        let dir = home.path().join(".qwen/usage");
        fs::create_dir_all(&dir)?;
        let ctx = super::super::test_server::context("qwen", home.path());

        assert_eq!(read_cached(&ctx, false, None), None);
        let file = dir.join("token-usage-1.jsonl");
        fs::write(&file, "{\"id\":\"a\",\"totalTokens\":10}\n")?;
        let first = read_cached(&ctx, false, None);
        assert_eq!(first, Some(json!({"tokens": 10})));

        // Unchanged fingerprint hits cache and returns the same total.
        assert_eq!(read_cached(&ctx, false, first.as_ref()), first);

        // Appending a new turn updates automatically on the next background read.
        fs::write(
            &file,
            "{\"id\":\"a\",\"totalTokens\":10}\n{\"id\":\"b\",\"totalTokens\":25}\n",
        )?;
        let second = read_cached(&ctx, false, first.as_ref());
        assert_eq!(second, Some(json!({"tokens": 35})));

        // A transient partial line during background refresh retains previous activity.
        fs::write(
            &file,
            "{\"id\":\"a\",\"totalTokens\":10}\n{\"id\":\"c\",\"totalTokens\":",
        )?;
        assert_eq!(read_cached(&ctx, false, second.as_ref()), second);

        // Once the line finishes writing, background refresh picks up the new total.
        fs::write(
            &file,
            "{\"id\":\"a\",\"totalTokens\":10}\n{\"id\":\"c\",\"totalTokens\":50}\n",
        )?;
        assert_eq!(
            read_cached(&ctx, false, second.as_ref()),
            Some(json!({"tokens": 60}))
        );
        Ok(())
    }
}
