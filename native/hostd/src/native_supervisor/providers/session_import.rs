//! Each provider's saved CLI conversations. The shared scanner
//! (`native_supervisor/session_import.rs`) owns enumeration, byte bounds,
//! caching and paging, and asks this table how to read a transcript.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Take};
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::{claude_import, codex_import, gemini_import};

/// The first lines of a transcript can hold megabytes of pasted content.
const READ_BUFFER_BYTES: usize = 64 * 1024;

type Titles = fn(account_dir: &Path) -> HashMap<String, String>;
type AccountDir = fn(profile_home: Option<&Path>, user_home: &Path) -> PathBuf;

/// What one provider declares to have its conversations listed and imported.
pub(crate) struct SessionImportSupport {
    pub(crate) kind: &'static str,
    /// Variable through which a profile's launch environment names its account.
    pub(crate) home_env: &'static str,
    /// The account directory for a profile's `home_env` value, or the base
    /// account's when there is none.
    pub(crate) account_dir: AccountDir,
    /// Transcript directory below the account directory.
    pub(crate) store: &'static str,
    /// Cheap filename filter applied before any read.
    pub(crate) accepts: fn(name: &str) -> bool,
    /// `None` when the file is not a user conversation.
    pub(crate) summarize: fn(file: &ImportFile<'_>) -> Option<ImportSummary>,
    /// Provider-kept titles by provider session id, read once per scan.
    pub(crate) titles: Option<Titles>,
    pub(crate) transcript: fn(path: &Path) -> ImportedTranscript,
}

const SESSION_IMPORT: &[SessionImportSupport] = &[
    claude_import::SUPPORT,
    codex_import::SUPPORT,
    gemini_import::SUPPORT,
];

pub(crate) fn session_import_support() -> &'static [SessionImportSupport] {
    SESSION_IMPORT
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ImportSummary {
    pub(crate) provider_session_id: String,
    pub(crate) cwd: Option<String>,
    pub(crate) started_at: Option<String>,
    pub(crate) model: Option<String>,
    /// First thing the user typed; the scanner compacts it.
    pub(crate) preview: Option<String>,
    pub(crate) title: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ImportRole {
    User,
    Assistant,
}

#[derive(Default)]
pub(crate) struct ImportedTranscript {
    pub(crate) provider_session_id: Option<String>,
    pub(crate) messages: Vec<(ImportRole, String)>,
}

/// One transcript, read only within the scanner's byte budgets.
pub(crate) struct ImportFile<'a> {
    pub(crate) path: &'a Path,
    pub(crate) head_bytes: u64,
    pub(crate) tail_bytes: u64,
}

impl ImportFile<'_> {
    /// Complete lines from the start of the file, up to the head budget.
    pub(crate) fn head_lines(&self) -> Lines {
        read_lines(self.path, self.head_bytes)
    }

    /// Complete lines within the tail budget at the end of the file.
    pub(crate) fn tail_lines(&self) -> Vec<String> {
        let read = || -> std::io::Result<Vec<String>> {
            let mut file = File::open(self.path)?;
            let size = file.metadata()?.len();
            let length = size.min(self.tail_bytes);
            file.seek(SeekFrom::Start(size - length))?;
            let mut buffer = Vec::new();
            file.take(length).read_to_end(&mut buffer)?;
            Ok(String::from_utf8_lossy(&buffer)
                .lines()
                .skip(usize::from(length < size))
                .map(str::to_owned)
                .collect())
        };
        read().unwrap_or_default()
    }
}

pub(crate) struct Lines {
    reader: Option<BufReader<Take<File>>>,
    truncates: bool,
}

/// Lines of `path`. A line cut off by `max_bytes` is dropped, never parsed.
pub(crate) fn read_lines(path: &Path, max_bytes: u64) -> Lines {
    let file = File::open(path).ok();
    let truncates = file
        .as_ref()
        .and_then(|file| file.metadata().ok())
        .is_some_and(|meta| meta.len() > max_bytes);
    Lines {
        reader: file.map(|file| BufReader::with_capacity(READ_BUFFER_BYTES, file.take(max_bytes))),
        truncates,
    }
}

impl Iterator for Lines {
    type Item = String;

    fn next(&mut self) -> Option<String> {
        let reader = self.reader.as_mut()?;
        let mut line = Vec::new();
        if reader.read_until(b'\n', &mut line).ok()? == 0 {
            return None;
        }
        if line.last() == Some(&b'\n') {
            line.pop();
        } else if self.truncates {
            return None;
        }
        Some(String::from_utf8_lossy(&line).into_owned())
    }
}

pub(crate) fn json_record(line: &str) -> Option<Value> {
    serde_json::from_str::<Value>(line.trim())
        .ok()
        .filter(Value::is_object)
}

/// A non-empty string field.
pub(crate) fn text_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().filter(|text| !text.is_empty())
}

/// Poracode's own provider-switch preamble.
const HANDOFF_PREAMBLE: &str = "[provider handoff]";

/// Removes the `<tag>…</tag>` blocks a CLI injects into user turns, plus the
/// handoff preamble.
pub(crate) fn strip_injected_context(text: &str, tags: &[&str]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('<') {
        let (before, block) = rest.split_at(start);
        out.push_str(before);
        let end = tags.iter().find_map(|tag| {
            let body = block[1..].strip_prefix(tag)?.strip_prefix('>')?;
            let close = format!("</{tag}>");
            Some(block.len() - body.len() + body.find(&close)? + close.len())
        });
        match end {
            Some(end) => rest = &block[end..],
            None => {
                out.push('<');
                rest = &block[1..];
            }
        }
    }
    out.push_str(rest);
    if let Some(start) = out.find(HANDOFF_PREAMBLE) {
        out.truncate(start);
    }
    out.trim().to_owned()
}
