//! Persistent per-file offset cache.
//!
//! Each entry remembers the stat identity of the file it was built from, the
//! byte offset of the last complete JSONL line, the per-model token totals for
//! everything read so far, and the dedup keys seen in that file. A later scan
//! can skip an unchanged file after one `stat`, or read only the appended
//! bytes after one seek.

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, BufWriter, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::fields::{FieldSpec, TokenTotals};

/// Bump when the cache layout changes; older caches are discarded, never
/// upgraded in place.
pub const CACHE_VERSION: u32 = 3;

/// One length-prefixed UTF-8 string per file keeps warm scans from allocating
/// a separate string for each key. Keys can contain arbitrary delimiters.
#[derive(Debug, Clone, Deserialize)]
#[serde(try_from = "String")]
pub struct SeenKeys {
    data: String,
    ranges: Vec<std::ops::Range<usize>>,
}

impl Serialize for SeenKeys {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.data)
    }
}

impl SeenKeys {
    pub fn iter(&self) -> impl ExactSizeIterator<Item = &str> {
        self.ranges.iter().map(|range| &self.data[range.clone()])
    }
}

impl<'a> FromIterator<&'a str> for SeenKeys {
    fn from_iter<I: IntoIterator<Item = &'a str>>(keys: I) -> Self {
        use std::fmt::Write as _;
        let keys = keys.into_iter();
        let mut data = String::new();
        let mut ranges = Vec::with_capacity(keys.size_hint().0);
        for key in keys {
            let _ = write!(data, "{}:", key.len());
            let start = data.len();
            data.push_str(key);
            ranges.push(start..data.len());
        }
        Self { data, ranges }
    }
}

impl TryFrom<String> for SeenKeys {
    type Error = &'static str;
    fn try_from(data: String) -> Result<Self, Self::Error> {
        let mut ranges = Vec::new();
        let mut rest = data.as_str();
        while !rest.is_empty() {
            let (len, tail) = rest.split_once(':').ok_or("missing key length")?;
            let len = len.parse::<usize>().map_err(|_| "invalid key length")?;
            let start = data.len() - tail.len();
            rest = tail.get(len..).ok_or("invalid key boundary")?;
            ranges.push(start..start + len);
        }
        Ok(Self { data, ranges })
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheFile {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub files: Vec<CachedFile>,
    pub field_spec: Option<FieldSpec>,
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
    pub seen_keys: SeenKeys,
    /// Fresh for each rewritten file so interrupted writes cannot replace
    /// contributions referenced by the previous main cache.
    pub sidecar_id: u64,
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

/// Stream the cache to an exclusive sibling before replacing it.
pub(crate) fn write_json(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let mut temporary = path.as_os_str().to_owned();
    temporary.push(format!(".tmp-{}", std::process::id()));
    let file = fs::File::create_new(&temporary)?;
    let result = (|| {
        let mut writer = BufWriter::with_capacity(64 * 1024, file);
        serde_json::to_writer(&mut writer, value)?;
        writer.flush()?;
        drop(writer);
        fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}
