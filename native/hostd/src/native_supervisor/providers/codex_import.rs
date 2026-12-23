//! Codex rollouts: `<home>/sessions/**/rollout-*.jsonl`. Identity is the
//! `session_meta.payload.id` resume uses, so a fork never takes its root's id.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::session_import::{
    ImportFile, ImportRole, ImportSummary, ImportedTranscript, SessionImportSupport, json_record,
    read_lines, strip_injected_context, text_field,
};

pub(super) const SUPPORT: SessionImportSupport = SessionImportSupport {
    kind: "codex",
    home_env: "CODEX_HOME",
    account_dir,
    store: "sessions",
    accepts,
    summarize,
    titles: Some(titles),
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

fn message_from(record: &Value) -> Option<(ImportRole, String)> {
    let item = &record["payload"];
    if record["type"] != "response_item" || item["type"] != "message" {
        return None;
    }
    let role = match item["role"].as_str()? {
        "user" => ImportRole::User,
        "assistant" => ImportRole::Assistant,
        _ => return None,
    };
    let raw: String = item["content"]
        .as_array()?
        .iter()
        .filter(|block| block["type"] == "input_text" || block["type"] == "output_text")
        .filter_map(|block| block["text"].as_str())
        .collect();
    let text = match role {
        ImportRole::User => strip_agents_heading(&strip_injected_context(&raw, INJECTED_TAGS))
            .trim()
            .to_owned(),
        ImportRole::Assistant => raw.trim().to_owned(),
    };
    (!text.is_empty()).then_some((role, text))
}

struct RolloutMeta {
    id: String,
    cwd: Option<String>,
    started_at: Option<String>,
    /// A sub-agent, `codex exec` or memory run rather than a conversation.
    internal: bool,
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

fn rollout_meta(path: &Path, first_line: &str) -> Option<RolloutMeta> {
    let id = id_from_name(path)?;
    // A header longer than the read budget does not parse; the filename still
    // carries the id.
    let Some(record) = json_record(first_line) else {
        return Some(RolloutMeta {
            id: id.to_owned(),
            cwd: None,
            started_at: None,
            internal: false,
        });
    };
    let payload = &record["payload"];
    let id = text_field(payload, "id").filter(|_| record["type"] == "session_meta")?;
    Some(RolloutMeta {
        id: id.to_owned(),
        cwd: text_field(payload, "cwd").map(str::to_owned),
        started_at: text_field(payload, "timestamp").map(str::to_owned),
        internal: payload["thread_source"] == "subagent"
            || payload["source"].get("subagent").is_some()
            || matches!(
                payload["source"].as_str(),
                Some("exec" | "memory_consolidation")
            )
            || payload["originator"] == "codex_exec",
    })
}

fn summarize(file: &ImportFile<'_>) -> Option<ImportSummary> {
    let mut lines = file.head_lines();
    let meta = rollout_meta(file.path, &lines.next().unwrap_or_default())?;
    if meta.internal {
        return None;
    }
    let mut summary = ImportSummary {
        provider_session_id: meta.id,
        cwd: meta.cwd,
        started_at: meta.started_at,
        ..ImportSummary::default()
    };
    for record in lines.filter_map(|line| json_record(&line)) {
        if summary.model.is_none() && record["type"] == "turn_context" {
            summary.model = text_field(&record["payload"], "model").map(str::to_owned);
        }
        if summary.preview.is_none()
            && let Some((ImportRole::User, text)) = message_from(&record)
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
    let mut entries: Vec<(String, String, String)> =
        read_lines(&home.join("session_index.jsonl"), u64::MAX)
            .filter_map(|line| json_record(&line))
            .filter_map(|record| {
                Some((
                    text_field(&record, "updated_at")?.to_owned(),
                    text_field(&record, "id")?.to_owned(),
                    record["thread_name"]
                        .as_str()
                        .unwrap_or_default()
                        .trim()
                        .to_owned(),
                ))
            })
            .collect();
    entries.sort_by_key(|(updated_at, ..)| updated_at.parse::<jiff::Timestamp>().ok());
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
            .and_then(|first| rollout_meta(path, &first))
            .map(|meta| meta.id),
        messages: lines
            .filter_map(|line| json_record(&line))
            .filter_map(|record| message_from(&record))
            .collect(),
    }
}
