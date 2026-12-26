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
    /// Relative filename under `account_dir` backing `titles`, so the scanner
    /// can skip re-reading unchanged title indexes.
    pub(crate) titles_file: Option<&'static str>,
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
    pub(crate) size: u64,
    pub(crate) head_bytes: u64,
    pub(crate) tail_bytes: u64,
}

fn non_empty_lines(slice: &[u8]) -> impl DoubleEndedIterator<Item = &[u8]> {
    slice
        .split(|&b| b == b'\n')
        .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
        .filter(|line| !line.is_empty())
}

/// Complete line slices from a head byte buffer. When `truncated` is true, an
/// incomplete final line (no trailing `\n`) is dropped so cut-off JSON is never
/// parsed.
pub(crate) fn complete_head_lines(
    buf: &[u8],
    truncated: bool,
) -> impl DoubleEndedIterator<Item = &[u8]> {
    let slice = if truncated {
        match buf.iter().rposition(|&b| b == b'\n') {
            Some(pos) => &buf[..=pos],
            None => &[],
        }
    } else {
        buf
    };
    non_empty_lines(slice)
}

/// Complete line slices from a tail byte buffer. When `skip_first` is true (the
/// tail started mid-file), the partial leading line is skipped.
pub(crate) fn complete_tail_lines(
    buf: &[u8],
    skip_first: bool,
) -> impl DoubleEndedIterator<Item = &[u8]> {
    let slice = if skip_first {
        match buf.iter().position(|&b| b == b'\n') {
            Some(pos) => &buf[pos + 1..],
            None => &[],
        }
    } else {
        buf
    };
    non_empty_lines(slice)
}

/// Fast substring check over raw bytes before UTF-8 decoding or JSON parsing.
pub(crate) fn bytes_contains(haystack: &[u8], needle: &[u8]) -> bool {
    let Some((&first, rest)) = needle.split_first() else {
        return true;
    };
    if needle.len() > haystack.len() {
        return false;
    }
    let last_start = haystack.len() - needle.len();
    let mut offset = 0;
    while offset <= last_start {
        let Some(pos) = haystack[offset..=last_start]
            .iter()
            .position(|&b| b == first)
        else {
            return false;
        };
        let start = offset + pos;
        if haystack[start + 1..start + needle.len()] == *rest {
            return true;
        }
        offset = start + 1;
    }
    false
}

/// Head and optional tail bytes read through a single file handle.
pub(crate) struct HeadAndTail {
    pub(crate) head: Vec<u8>,
    /// True when the file exceeded `head_bytes`.
    pub(crate) head_truncated: bool,
    /// Populated only when the file exceeded `head_bytes`, a tail needle was
    /// requested, and that needle appeared in the tail bytes.
    pub(crate) tail: Option<Vec<u8>>,
    /// True when `tail` started mid-file (its first partial line must be skipped).
    pub(crate) tail_skip_first: bool,
}

impl ImportFile<'_> {
    /// Opens the transcript once and reads up to `head_bytes` (+1 sentinel byte
    /// to detect truncation accurately even if the file grew or shrank after
    /// `discover()`). If truncated and `tail_needle` is `Some`, seeks the same
    /// handle to the true end of file to read `tail_bytes` and drops the tail
    /// unless `tail_needle` appears in it.
    pub(crate) fn read_head_and_tail(&self, tail_needle: Option<&[u8]>) -> Option<HeadAndTail> {
        let mut file = File::open(self.path).ok()?;
        let probe_limit = self.head_bytes.saturating_add(1);
        let head_cap = usize::try_from(self.size.min(probe_limit)).unwrap_or(usize::MAX);
        let mut head = Vec::with_capacity(head_cap);
        file.by_ref()
            .take(probe_limit)
            .read_to_end(&mut head)
            .ok()?;
        let head_truncated = (head.len() as u64) > self.head_bytes;
        if head_truncated && let Ok(keep) = usize::try_from(self.head_bytes) {
            head.truncate(keep);
        }
        let Some(needle) = tail_needle.filter(|_| head_truncated) else {
            return Some(HeadAndTail {
                head,
                head_truncated,
                tail: None,
                tail_skip_first: false,
            });
        };
        let actual_size = file.seek(SeekFrom::End(0)).ok()?;
        let tail_len = actual_size.min(self.tail_bytes);
        let tail_start = actual_size.saturating_sub(tail_len);
        let tail = if file.seek(SeekFrom::Start(tail_start)).is_ok() {
            let tail_cap = usize::try_from(tail_len).unwrap_or(usize::MAX);
            let mut buf = Vec::with_capacity(tail_cap);
            if file.take(tail_len).read_to_end(&mut buf).is_ok() && bytes_contains(&buf, needle) {
                Some(buf)
            } else {
                None
            }
        } else {
            None
        };
        Some(HeadAndTail {
            head,
            head_truncated,
            tail,
            tail_skip_first: tail_start > 0,
        })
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

pub(crate) fn json_record_bytes(line: &[u8]) -> Option<Value> {
    serde_json::from_slice::<Value>(line)
        .ok()
        .filter(Value::is_object)
}

/// Poracode's own provider-switch preamble.
const HANDOFF_PREAMBLE: &str = "[provider handoff]";
/// Legacy Poracode multi-repository preamble before XML tagging.
const LEGACY_REPOSITORIES_PREAMBLE: &str =
    "[repositories] This project has several Git repositories.";

/// Matches a balanced `<poracode_[a-z0-9_]+>...</poracode_...>` host-injected
/// XML block at the start of `block` (which starts with `<`).
fn poracode_tag_block_len(block: &str) -> Option<usize> {
    let after_lt = block.strip_prefix('<')?;
    let gt = after_lt.find('>')?;
    let tag = &after_lt[..gt];
    let prefix = tag.get(.."poracode_".len())?;
    if !prefix.eq_ignore_ascii_case("poracode_")
        || tag.len() == "poracode_".len()
        || !tag
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    {
        return None;
    }
    let body = &after_lt[gt + 1..];
    let close_lower = format!("</{}>", tag.to_ascii_lowercase());
    let close_bytes = close_lower.as_bytes();
    let body_bytes = body.as_bytes();
    let mut search_from = 0;
    while let Some(rel) = body[search_from..].find("</") {
        let pos = search_from + rel;
        let candidate = body_bytes.get(pos..pos + close_bytes.len())?;
        if candidate.eq_ignore_ascii_case(close_bytes) {
            return Some(1 + gt + 1 + pos + close_bytes.len());
        }
        search_from = pos + 2;
    }
    None
}

/// Removes the `<tag>…</tag>` blocks a CLI or Poracode injects into user turns,
/// plus the handoff and legacy repository preambles.
pub(crate) fn strip_injected_context(text: &str, tags: &[&str]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('<') {
        let (before, block) = rest.split_at(start);
        out.push_str(before);
        let end = poracode_tag_block_len(block).or_else(|| {
            tags.iter().find_map(|tag| {
                let body = block[1..].strip_prefix(tag)?.strip_prefix('>')?;
                let close = format!("</{tag}>");
                Some(block.len() - body.len() + body.find(&close)? + close.len())
            })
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
    let mut trimmed = out.trim();
    if trimmed.starts_with(LEGACY_REPOSITORIES_PREAMBLE) {
        trimmed = trimmed
            .split_once("\n\n")
            .map_or("", |(_, after)| after.trim());
    }
    trimmed.to_owned()
}
