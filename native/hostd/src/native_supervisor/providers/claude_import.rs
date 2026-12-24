//! Claude Code transcripts: `<config>/projects/<encoded cwd>/<session id>.jsonl`.
//! The file stem is the id `--resume` looks up; `agent-*` files and sidechain
//! logs are sub-agent traffic, not conversations of their own.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::session_import::{
    ImportFile, ImportRole, ImportSummary, ImportedTranscript, SessionImportSupport, json_record,
    read_lines, strip_injected_context, text_field,
};

pub(super) const SUPPORT: SessionImportSupport = SessionImportSupport {
    kind: "claude",
    home_env: "CLAUDE_CONFIG_DIR",
    account_dir,
    store: "projects",
    accepts,
    summarize,
    titles: None,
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

fn text_from_content(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|block| block["type"] == "text")
            .filter_map(|block| block["text"].as_str())
            .collect(),
        _ => String::new(),
    }
}

/// A turn the user saw in their own pane, or `None` for machinery.
fn message_from(record: &Value) -> Option<(ImportRole, String)> {
    let role = match record["type"].as_str()? {
        "user" => ImportRole::User,
        "assistant" => ImportRole::Assistant,
        _ => return None,
    };
    if record["isSidechain"] == true || record["isMeta"] == true {
        return None;
    }
    let raw = text_from_content(&record["message"]["content"]);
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

fn custom_title(record: &Value) -> Option<String> {
    let key = match record["type"].as_str()? {
        "custom-title" => "customTitle",
        "summary" => "summary",
        _ => return None,
    };
    let title = record[key].as_str()?.trim();
    (!title.is_empty()).then(|| title.to_owned())
}

fn stem(path: &Path) -> String {
    path.file_stem()
        .map_or_else(String::new, |stem| stem.to_string_lossy().into_owned())
}

fn summarize(file: &ImportFile<'_>) -> Option<ImportSummary> {
    let mut summary = ImportSummary::default();
    let mut saw_turn = false;
    for record in file.head_lines().filter_map(|line| json_record(&line)) {
        summary.title = custom_title(&record).or(summary.title);
        let kind = record["type"].as_str().unwrap_or_default();
        if kind != "user" && kind != "assistant" {
            continue;
        }
        if !saw_turn && record["isSidechain"] == true {
            return None;
        }
        saw_turn = true;
        if summary.cwd.is_none() {
            summary.cwd = text_field(&record, "cwd").map(str::to_owned);
        }
        if summary.started_at.is_none() {
            summary.started_at = text_field(&record, "timestamp").map(str::to_owned);
        }
        if summary.model.is_none() && kind == "assistant" {
            summary.model = text_field(&record["message"], "model")
                .filter(|model| *model != "<synthetic>")
                .map(str::to_owned);
        }
        if summary.preview.is_none()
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
    let renamed = file
        .tail_lines()
        .iter()
        .rev()
        .filter(|line| line.contains("custom-title"))
        .find_map(|line| json_record(line).and_then(|record| custom_title(&record)));
    summary.title = renamed.or(summary.title);
    summary.provider_session_id = stem(file.path);
    Some(summary)
}

fn transcript(path: &Path) -> ImportedTranscript {
    ImportedTranscript {
        provider_session_id: Some(stem(path)),
        messages: read_lines(path, u64::MAX)
            .filter_map(|line| json_record(&line))
            .filter_map(|record| message_from(&record))
            .collect(),
    }
}
