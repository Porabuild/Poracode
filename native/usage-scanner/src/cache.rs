//! Persistent per-file offset cache.
//!
//! Each entry remembers the stat identity of the file it was built from, the
//! byte offset of the last complete JSONL line, the per-model token totals for
//! everything read so far, and the dedup keys seen in that file. A later scan
//! can skip an unchanged file after one `stat`, or read only the appended
//! bytes after one seek.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::fields::TokenTotals;

/// Bump when the cache layout changes; older caches are discarded, never
/// upgraded in place.
pub const CACHE_VERSION: u32 = 1;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheFile {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub files: Vec<CachedFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedFile {
    pub path: String,
    pub mtime_ms: f64,
    pub size: u64,
    /// Byte offset of the last complete line that was processed.
    pub offset: u64,
    pub per_model_tokens: BTreeMap<String, TokenTotals>,
    pub seen_keys: Vec<String>,
    /// True when at least one accepted record had no timestamp.
    #[serde(default)]
    pub has_untimed: bool,
    /// Lowest timestamp among accepted records that carried one.
    #[serde(default)]
    pub min_ts_ms: Option<i64>,
    /// Highest timestamp among accepted records that carried one.
    #[serde(default)]
    pub max_ts_ms: Option<i64>,
    /// Hash of the first bytes of the file, used to detect an in-place rewrite
    /// that kept the cached offset before the file grew.
    #[serde(default)]
    pub prefix_hash: String,
}

/// Load a cache, or an empty one when the file is absent, unreadable,
/// malformed, or written by an incompatible scanner version.
#[must_use]
pub fn load(path: &Path) -> CacheFile {
    let Ok(bytes) = fs::read(path) else {
        return CacheFile::default();
    };
    let Ok(cache) = serde_json::from_slice::<CacheFile>(&bytes) else {
        return CacheFile::default();
    };
    if cache.version != CACHE_VERSION {
        return CacheFile::default();
    }
    cache
}

/// Persist the cache atomically through a sibling temporary file.
///
/// Failure is non-fatal: the scan still returns correct totals, and the next
/// run simply starts from a cold cache.
pub fn save(path: &Path, cache: &CacheFile) {
    let Some(parent) = path.parent() else {
        return;
    };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    let Some(file_name) = path.file_name().and_then(|value| value.to_str()) else {
        return;
    };
    let temporary = path.with_file_name(format!("{file_name}.tmp-{}", std::process::id()));
    let Ok(bytes) = serde_json::to_vec(cache) else {
        return;
    };
    if fs::write(&temporary, bytes).is_err() {
        let _ = fs::remove_file(&temporary);
        return;
    }
    if fs::rename(&temporary, path).is_err() {
        // Windows cannot replace an existing destination with rename.
        let _ = fs::remove_file(path);
        let _ = fs::rename(&temporary, path);
        let _ = fs::remove_file(&temporary);
    }
}
