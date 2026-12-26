//! Codex rollouts: `<home>/sessions/**/rollout-*.jsonl`. Identity is the
//! `session_meta.payload.id` resume uses, so a fork never takes its root's id.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::Value;

use super::session_import::{
    ImportFile, ImportRole, ImportSummary, ImportedTranscript, SessionImportSupport,
    bytes_contains, complete_head_lines, read_lines, strip_injected_context,
};

pub(super) const SUPPORT: SessionImportSupport = SessionImportSupport {
    kind: "codex",
    home_env: "CODEX_HOME",
    account_dir,
    store: "sessions",
    accepts,
    summarize,
    titles: Some(titles),
    titles_file: Some("session_index.jsonl"),
    transcript,
};

/// Context Codex packs into `user` turns ahead of what the user typed.
const INJECTED_TAGS: &[&str] = &[
    "app-context",
    "recommended_plugins",
    "environment_context",
    "user_instructions",
    "INSTRUCTIONS",
];
const AGENTS_HEADING: &str = "AGENTS.md instructions";

fn account_dir(profile_home: Option<&Path>, user_home: &Path) -> PathBuf {
    profile_home.map_or_else(|| user_home.join(".codex"), Path::to_path_buf)
}

fn accepts(name: &str) -> bool {
    name.starts_with("rollout-") && name.ends_with(".jsonl")
}

fn strip_agents_heading(text: &str) -> &str {
    let is_heading = text
        .trim_start()
        .strip_prefix('#')
        .is_some_and(|rest| rest.trim_start().starts_with(AGENTS_HEADING));
    if !is_heading {
        return text;
    }
    text.split_once('\n').map_or("", |(_, rest)| rest)
}

struct RolloutMeta {
    id: String,
    cwd: Option<String>,
    started_at: Option<String>,
    /// A sub-agent, `codex exec` or memory run rather than a conversation.
    internal: bool,
}

#[derive(Deserialize)]
struct RolloutMetaRecord {
    #[serde(rename = "type")]
    kind: Option<String>,
    payload: Option<RolloutMetaPayload>,
}

#[derive(Deserialize)]
struct RolloutMetaPayload {
    id: Option<String>,
    cwd: Option<String>,
    timestamp: Option<String>,
    thread_source: Option<String>,
    source: Option<Value>,
    originator: Option<String>,
}

#[derive(Deserialize)]
struct TurnContextRecord {
    #[serde(rename = "type")]
    kind: Option<String>,
    payload: Option<TurnContextPayload>,
}

#[derive(Deserialize)]
struct TurnContextPayload {
    model: Option<String>,
}

#[derive(Deserialize)]
struct ResponseItemRecord {
    #[serde(rename = "type")]
    kind: Option<String>,
    payload: Option<ResponseItemPayload>,
}

#[derive(Deserialize)]
struct ResponseItemPayload {
    #[serde(rename = "type")]
    kind: Option<String>,
    role: Option<String>,
    content: Option<Vec<ResponseItemContent>>,
}

#[derive(Deserialize)]
struct ResponseItemContent {
    #[serde(rename = "type")]
    kind: Option<String>,
    text: Option<String>,
}

#[derive(Deserialize)]
struct IndexEntry {
    id: Option<String>,
    updated_at: Option<String>,
    thread_name: Option<String>,
}

/// The id after `rollout-YYYY-MM-DDTHH-MM-SS-`.
fn id_from_name(path: &Path) -> Option<&str> {
    let rest = path
        .file_name()?
        .to_str()?
        .strip_prefix("rollout-")?
        .strip_suffix(".jsonl")?;
    let stamp = rest.get(..20)?;
    let shaped = stamp.bytes().enumerate().all(|(index, byte)| match index {
        4 | 7 | 13 | 16 | 19 => byte == b'-',
        10 => byte == b'T',
        _ => byte.is_ascii_digit(),
    });
    rest.get(20..).filter(|id| shaped && !id.is_empty())
}

fn rollout_meta_from_bytes(path: &Path, first_line: &[u8]) -> Option<RolloutMeta> {
    let id = id_from_name(path)?;
    // A header longer than the read budget does not parse; the filename still
    // carries the id.
    let Ok(record) = serde_json::from_slice::<RolloutMetaRecord>(first_line) else {
        return Some(RolloutMeta {
            id: id.to_owned(),
            cwd: None,
            started_at: None,
            internal: false,
        });
    };
    if record.kind.as_deref() != Some("session_meta") {
        return None;
    }
    let payload = record.payload?;
    let id = payload.id.filter(|value| !value.is_empty())?;
    let source = payload.source.as_ref();
    let internal = payload.thread_source.as_deref() == Some("subagent")
        || source.is_some_and(|value| value.get("subagent").is_some())
        || matches!(
            source.and_then(Value::as_str),
            Some("exec" | "memory_consolidation")
        )
        || payload.originator.as_deref() == Some("codex_exec");
    Some(RolloutMeta {
        id,
        cwd: payload.cwd.filter(|value| !value.is_empty()),
        started_at: payload.timestamp.filter(|value| !value.is_empty()),
        internal,
    })
}

fn message_from_line(line: &[u8]) -> Option<(ImportRole, String)> {
    let record = serde_json::from_slice::<ResponseItemRecord>(line).ok()?;
    if record.kind.as_deref() != Some("response_item") {
        return None;
    }
    let item = record.payload?;
    if item.kind.as_deref() != Some("message") {
        return None;
    }
    let role = match item.role.as_deref()? {
        "user" => ImportRole::User,
        "assistant" => ImportRole::Assistant,
        _ => return None,
    };
    let raw: String = item
        .content?
        .iter()
        .filter(|block| matches!(block.kind.as_deref(), Some("input_text" | "output_text")))
        .filter_map(|block| block.text.as_deref())
        .collect();
    let text = match role {
        ImportRole::User => strip_agents_heading(&strip_injected_context(&raw, INJECTED_TAGS))
            .trim()
            .to_owned(),
        ImportRole::Assistant => raw.trim().to_owned(),
    };
    (!text.is_empty()).then_some((role, text))
}

fn summarize(file: &ImportFile<'_>) -> Option<ImportSummary> {
    let data = file.read_head_and_tail(None)?;
    let mut lines = complete_head_lines(&data.head, data.head_truncated);
    let first = lines.next().unwrap_or_default();
    let meta = rollout_meta_from_bytes(file.path, first)?;
    if meta.internal {
        return None;
    }
    let mut summary = ImportSummary {
        provider_session_id: meta.id,
        cwd: meta.cwd,
        started_at: meta.started_at,
        ..ImportSummary::default()
    };
    for line in lines {
        if summary.model.is_none()
            && bytes_contains(line, b"\"turn_context\"")
            && let Ok(record) = serde_json::from_slice::<TurnContextRecord>(line)
            && record.kind.as_deref() == Some("turn_context")
        {
            summary.model = record
                .payload
                .and_then(|payload| payload.model)
                .filter(|model| !model.is_empty());
        } else if summary.preview.is_none()
            && bytes_contains(line, b"\"response_item\"")
            && bytes_contains(line, b"\"user\"")
            && let Some((ImportRole::User, text)) = message_from_line(line)
        {
            summary.preview = Some(text);
        }
        if summary.preview.is_some() && summary.model.is_some() {
            break;
        }
    }
    Some(summary)
}

/// `session_index.jsonl`: the newest non-empty name of each session.
fn titles(home: &Path) -> HashMap<String, String> {
    let mut entries: Vec<(Option<jiff::Timestamp>, String, String)> =
        read_lines(&home.join("session_index.jsonl"), u64::MAX)
            .filter_map(|line| serde_json::from_str::<IndexEntry>(line.trim()).ok())
            .filter_map(|entry| {
                let updated_at = entry.updated_at.filter(|value| !value.is_empty())?;
                let id = entry.id.filter(|value| !value.is_empty())?;
                let name = entry.thread_name.unwrap_or_default().trim().to_owned();
                Some((updated_at.parse::<jiff::Timestamp>().ok(), id, name))
            })
            .collect();
    entries.sort_by_key(|(updated_at, ..)| *updated_at);
    entries
        .into_iter()
        .filter(|(.., name)| !name.is_empty())
        .map(|(_, id, name)| (id, name))
        .collect()
}

fn transcript(path: &Path) -> ImportedTranscript {
    let mut lines = read_lines(path, u64::MAX);
    ImportedTranscript {
        provider_session_id: lines
            .next()
            .and_then(|first| rollout_meta_from_bytes(path, first.as_bytes()))
            .map(|meta| meta.id),
        messages: lines
            .filter(|line| bytes_contains(line.as_bytes(), b"\"response_item\""))
            .filter_map(|line| message_from_line(line.trim().as_bytes()))
            .collect(),
    }
}
