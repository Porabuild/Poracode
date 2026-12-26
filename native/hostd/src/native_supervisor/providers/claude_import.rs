//! Claude Code transcripts: `<config>/projects/<encoded cwd>/<session id>.jsonl`.
//! The file stem is the id `--resume` looks up; `agent-*` files and sidechain
//! logs are sub-agent traffic, not conversations of their own.

use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde::de::IgnoredAny;

use super::session_import::{
    ImportFile, ImportRole, ImportSummary, ImportedTranscript, SessionImportSupport,
    bytes_contains, complete_head_lines, complete_tail_lines, read_lines, strip_injected_context,
};

pub(super) const SUPPORT: SessionImportSupport = SessionImportSupport {
    kind: "claude",
    home_env: "CLAUDE_CONFIG_DIR",
    account_dir,
    store: "projects",
    accepts,
    summarize,
    titles: None,
    titles_file: None,
    transcript,
};

/// Machine blocks Claude Code writes into the `user` role.
const INJECTED_TAGS: &[&str] = &[
    "system-reminder",
    "task-notification",
    "local-command-stdout",
    "local-command-stderr",
    "local-command-caveat",
    "command-name",
    "command-message",
    "command-args",
];
const INTERRUPTION_MARKERS: [&str; 2] = [
    "[Request interrupted by user]",
    "[Request interrupted by user for tool use]",
];

fn account_dir(profile_home: Option<&Path>, user_home: &Path) -> PathBuf {
    profile_home.map_or_else(|| user_home.join(".claude"), Path::to_path_buf)
}

fn accepts(name: &str) -> bool {
    name.ends_with(".jsonl") && !name.starts_with("agent-")
}

fn stem(path: &Path) -> String {
    path.file_stem()
        .map_or_else(String::new, |stem| stem.to_string_lossy().into_owned())
}

#[derive(Deserialize)]
struct TranscriptRecord {
    #[serde(rename = "type")]
    kind: Option<String>,
    cwd: Option<String>,
    timestamp: Option<String>,
    #[serde(rename = "isSidechain")]
    is_sidechain: Option<bool>,
    #[serde(rename = "isMeta")]
    is_meta: Option<bool>,
    #[serde(rename = "customTitle")]
    custom_title: Option<String>,
    summary: Option<String>,
    message: Option<RecordMessage>,
}

#[derive(Deserialize)]
struct RecordMessage {
    model: Option<String>,
    content: Option<RecordContent>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RecordContent {
    Text(String),
    Blocks(Vec<RecordBlock>),
    Other(IgnoredAny),
}

#[derive(Deserialize)]
struct RecordBlock {
    #[serde(rename = "type")]
    kind: Option<String>,
    text: Option<String>,
}

#[derive(Deserialize)]
struct TitleRecord {
    #[serde(rename = "type")]
    kind: Option<String>,
    #[serde(rename = "customTitle")]
    custom_title: Option<String>,
}

fn non_empty_owned(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.is_empty())
}

fn record_title(record: &TranscriptRecord) -> Option<String> {
    let raw = match record.kind.as_deref()? {
        "custom-title" => record.custom_title.as_deref()?,
        "summary" => record.summary.as_deref()?,
        _ => return None,
    };
    let trimmed = raw.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// A turn the user saw in their own pane, or `None` for machinery.
fn message_from(record: &TranscriptRecord) -> Option<(ImportRole, String)> {
    let role = match record.kind.as_deref()? {
        "user" => ImportRole::User,
        "assistant" => ImportRole::Assistant,
        _ => return None,
    };
    if record.is_sidechain == Some(true) || record.is_meta == Some(true) {
        return None;
    }
    let content = record.message.as_ref()?.content.as_ref()?;
    let raw = match content {
        RecordContent::Text(text) => text.clone(),
        RecordContent::Blocks(blocks) => blocks
            .iter()
            .filter(|block| block.kind.as_deref() == Some("text"))
            .filter_map(|block| block.text.as_deref())
            .collect(),
        RecordContent::Other(_) => String::new(),
    };
    let text = match role {
        ImportRole::User => strip_injected_context(&raw, INJECTED_TAGS),
        ImportRole::Assistant => raw.trim().to_owned(),
    };
    if text.is_empty()
        || (role == ImportRole::User && INTERRUPTION_MARKERS.contains(&text.as_str()))
    {
        return None;
    }
    Some((role, text))
}

fn line_has_turn(line: &[u8]) -> bool {
    bytes_contains(line, b"\"user\"") || bytes_contains(line, b"\"assistant\"")
}

fn line_relevant_for_summary(line: &[u8]) -> bool {
    line_has_turn(line)
        || bytes_contains(line, b"\"custom-title\"")
        || bytes_contains(line, b"\"summary\"")
}

fn renamed_title_in_tail(tail: &[u8], skip_first: bool) -> Option<String> {
    if !bytes_contains(tail, b"custom-title") {
        return None;
    }
    complete_tail_lines(tail, skip_first)
        .rev()
        .filter(|line| bytes_contains(line, b"custom-title"))
        .find_map(|line| {
            let record = serde_json::from_slice::<TitleRecord>(line).ok()?;
            if record.kind.as_deref() != Some("custom-title") {
                return None;
            }
            let title = record.custom_title?.trim().to_owned();
            (!title.is_empty()).then_some(title)
        })
}

fn summarize(file: &ImportFile<'_>) -> Option<ImportSummary> {
    let data = file.read_head_and_tail(Some(b"custom-title"))?;
    let mut summary = ImportSummary::default();
    let mut saw_turn = false;
    for line in complete_head_lines(&data.head, data.head_truncated) {
        if !line_relevant_for_summary(line) {
            continue;
        }
        let Ok(mut record) = serde_json::from_slice::<TranscriptRecord>(line) else {
            continue;
        };
        summary.title = record_title(&record).or(summary.title);
        let kind = record.kind.as_deref().unwrap_or_default();
        if kind != "user" && kind != "assistant" {
            continue;
        }
        if !saw_turn && record.is_sidechain == Some(true) {
            return None;
        }
        saw_turn = true;
        if summary.cwd.is_none() {
            summary.cwd = non_empty_owned(record.cwd.take());
        }
        if summary.started_at.is_none() {
            summary.started_at = non_empty_owned(record.timestamp.take());
        }
        if summary.model.is_none() && kind == "assistant" {
            summary.model = record
                .message
                .as_ref()
                .and_then(|msg| msg.model.as_deref())
                .filter(|model| !model.is_empty() && *model != "<synthetic>")
                .map(str::to_owned);
        }
        if summary.preview.is_none()
            && kind == "user"
            && let Some((ImportRole::User, text)) = message_from(&record)
        {
            summary.preview = Some(text);
        }
        if summary.preview.is_some() && summary.model.is_some() && summary.cwd.is_some() {
            break;
        }
    }
    if !saw_turn {
        return None;
    }
    // `/rename` appends its title, so the newest one sits near the end.
    // When the entire file fit into `head`, reuse its trailing slice without
    // opening the file a second time.
    let renamed = if let Some(tail) = data.tail.as_deref() {
        renamed_title_in_tail(tail, data.tail_skip_first)
    } else if !data.head_truncated {
        let tail_len = usize::try_from(file.tail_bytes).unwrap_or(usize::MAX);
        let start = data.head.len().saturating_sub(tail_len);
        renamed_title_in_tail(&data.head[start..], start > 0)
    } else {
        None
    };
    summary.title = renamed.or(summary.title);
    summary.provider_session_id = stem(file.path);
    Some(summary)
}

fn transcript(path: &Path) -> ImportedTranscript {
    ImportedTranscript {
        provider_session_id: Some(stem(path)),
        messages: read_lines(path, u64::MAX)
            .filter(|line| line_has_turn(line.as_bytes()))
            .filter_map(|line| serde_json::from_str::<TranscriptRecord>(line.trim()).ok())
            .filter_map(|record| message_from(&record))
            .collect(),
    }
}
