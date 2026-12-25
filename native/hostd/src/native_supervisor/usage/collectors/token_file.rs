//! OAuth tokens another tool keeps in a file: one renewal per file at a time,
//! and replacements no reader can see half-written.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

use serde_json::Value;

static RENEWALS: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = LazyLock::new(Mutex::default);

/// Run `renew` alone for `path`. Spending a rotating refresh token twice signs
/// its owner out.
pub(super) fn renewing<T>(path: &Path, renew: impl FnOnce() -> T) -> T {
    let gate = Arc::clone(
        RENEWALS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entry(path.to_path_buf())
            .or_default(),
    );
    let _alone = gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    renew()
}

pub(super) fn read(path: &Path) -> Option<(String, Value)> {
    let content = std::fs::read_to_string(path).ok()?;
    let value = serde_json::from_str(&content).ok()?;
    Some((content, value))
}

/// Keep the file private to its owner. A failed write is not fatal: the token
/// in hand still works for this read. Returns `true` when the file was replaced.
pub(super) fn write(path: &Path, content: &str) -> bool {
    match crate::private_file::replace(path, content) {
        Ok(()) => true,
        Err(error) => {
            eprintln!("Could not store a renewed usage token: {error}");
            false
        }
    }
}

pub(super) fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}
