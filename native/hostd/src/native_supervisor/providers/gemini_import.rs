//! Gemini CLI chats: `<home>/tmp/<project>/chats/session-*.json` documents, or
//! `.jsonl` logs whose `$set`, `$patch` and `$rewindTo` records are replayed.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::session_import::{
    ImportFile, ImportRole, ImportSummary, ImportedTranscript, SessionImportSupport,
    bytes_contains, complete_head_lines, complete_tail_lines, json_record_bytes, read_lines,
    strip_injected_context,
};

pub(super) const SUPPORT: SessionImportSupport = SessionImportSupport {
    kind: "gemini",
    home_env: "GEMINI_CLI_HOME",
    account_dir,
    store: "tmp",
    accepts,
    summarize,
    titles: None,
    titles_file: None,
    transcript,
};

/// Larger `.json` documents are left out of the list rather than parsed.
const MAX_JSON_SUMMARY_BYTES: u64 = 16 * 1024 * 1024;

fn account_dir(profile_home: Option<&Path>, user_home: &Path) -> PathBuf {
    if let Some(home) = profile_home {
        return home.join(".gemini");
    }
    let var = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty());
    if let Some(home) = var("GEMINI_CLI_HOME") {
        return PathBuf::from(home).join(".gemini");
    }
    var("GEMINI_HOME").map_or_else(|| user_home.join(".gemini"), PathBuf::from)
}

fn accepts(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.starts_with("session-") && (name.ends_with(".json") || name.ends_with(".jsonl"))
}

struct Message {
    id: String,
    kind: String,
    content: Value,
    model: Option<String>,
}

fn message(value: &Value) -> Option<Message> {
    Some(Message {
        id: value["id"].as_str()?.to_owned(),
        kind: value["type"].as_str()?.to_owned(),
        content: value["content"].clone(),
        model: value["model"].as_str().map(str::to_owned),
    })
}

#[derive(Default)]
struct Conversation {
    session_id: Option<String>,
    start_time: Option<String>,
    summary: Option<String>,
    kind: Option<String>,
    directories: Vec<String>,
    messages: Vec<Message>,
}

impl Conversation {
    fn merge_metadata(&mut self, record: &Value) {
        let field = |key: &str| record[key].as_str().map(str::to_owned);
        self.session_id = field("sessionId").or(self.session_id.take());
        self.start_time = field("startTime").or(self.start_time.take());
        self.summary = field("summary").or(self.summary.take());
        self.kind = field("kind").or(self.kind.take());
        if let Some(directories) = record["directories"].as_array() {
            self.directories = directories
                .iter()
                .filter_map(Value::as_str)
                .filter(|entry| !entry.is_empty())
                .map(str::to_owned)
                .collect();
        }
    }

    fn position(&self, id: &str) -> Option<usize> {
        self.messages.iter().position(|message| message.id == id)
    }

    /// Adds a message, or replaces the one with its id where it already sits.
    fn upsert(&mut self, message: Message) {
        match self.position(&message.id) {
            Some(index) => self.messages[index] = message,
            None => self.messages.push(message),
        }
    }

    fn set_messages(&mut self, messages: &Value) {
        if let Some(messages) = messages.as_array() {
            self.messages.clear();
            for entry in messages.iter().filter_map(message) {
                self.upsert(entry);
            }
        }
    }

    fn patch(&mut self, patch: &Value) {
        let updates = patch["updates"].as_array().into_iter().flatten();
        for update in std::iter::once(patch).chain(updates) {
            if let Some(index) = update["id"].as_str().and_then(|id| self.position(id))
                && let Some(content) = update.get("content")
            {
                self.messages[index].content = content.clone();
            }
        }
        for id in patch["removeIds"].as_array().into_iter().flatten() {
            if let Some(index) = id.as_str().and_then(|id| self.position(id)) {
                self.messages.remove(index);
            }
        }
        for id in patch["orderIds"].as_array().into_iter().flatten() {
            if let Some(index) = id.as_str().and_then(|id| self.position(id)) {
                let moved = self.messages.remove(index);
                self.messages.push(moved);
            }
        }
    }

    fn apply(&mut self, record: &Value) {
        if let Some(id) = record["$rewindTo"].as_str() {
            match self.position(id) {
                Some(index) => self.messages.truncate(index),
                None => self.messages.clear(),
            }
        } else if record["$patch"].is_object() {
            self.patch(&record["$patch"]);
        } else if record["$set"].is_object() {
            self.merge_metadata(&record["$set"]);
            self.set_messages(&record["$set"]["messages"]);
        } else if record["sessionId"].is_string() && record.get("id").is_none() {
            self.merge_metadata(record);
        } else if let Some(message) = message(record) {
            self.upsert(message);
        }
    }
}

fn is_jsonl(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("jsonl"))
}

fn from_lines<B: AsRef<[u8]>>(lines: impl Iterator<Item = B>) -> Option<Conversation> {
    let mut conversation = Conversation::default();
    let mut parsed = false;
    for record in lines.filter_map(|line| json_record_bytes(line.as_ref())) {
        parsed = true;
        conversation.apply(&record);
    }
    parsed.then_some(conversation)
}

fn from_document(path: &Path) -> Option<Conversation> {
    let bytes = std::fs::read(path).ok()?;
    let record = json_record_bytes(&bytes)?;
    let mut conversation = Conversation::default();
    conversation.merge_metadata(&record);
    conversation.set_messages(&record["messages"]);
    Some(conversation)
}

fn part_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| part.as_str().or_else(|| part["text"].as_str()))
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        other => other["text"].as_str().unwrap_or_default().to_owned(),
    }
}

fn imported(messages: &[Message]) -> Vec<(ImportRole, String)> {
    messages
        .iter()
        .filter_map(|message| {
            let (role, text) = match message.kind.as_str() {
                "user" => (
                    ImportRole::User,
                    strip_injected_context(&part_text(&message.content), &[]),
                ),
                "gemini" => (
                    ImportRole::Assistant,
                    part_text(&message.content).trim().to_owned(),
                ),
                _ => return None,
            };
            (!text.is_empty()).then_some((role, text))
        })
        .collect()
}

/// The chat's own directory list, or the project folder's `.project_root`.
fn conversation_cwd(path: &Path, conversation: &Conversation) -> Option<String> {
    let listed = conversation
        .directories
        .iter()
        .map(|entry| entry.trim())
        .find(|entry| !entry.is_empty());
    if let Some(directory) = listed {
        return Some(directory.to_owned());
    }
    let marker = path.parent()?.parent()?.join(".project_root");
    let root = std::fs::read_to_string(marker).ok()?;
    Some(root.trim().to_owned()).filter(|root| !root.is_empty())
}

fn summarize(file: &ImportFile<'_>) -> Option<ImportSummary> {
    if file.path.parent()?.file_name()? != "chats" {
        return None;
    }
    let mut conversation = if is_jsonl(file.path) {
        let data = file.read_head_and_tail(Some(b"summary"))?;
        let mut conversation = from_lines(complete_head_lines(&data.head, data.head_truncated))?;
        // The CLI appends the chat's title after the turns it names.
        if let Some(tail) = data.tail.as_deref() {
            for line in complete_tail_lines(tail, data.tail_skip_first) {
                if !bytes_contains(line, b"summary") {
                    continue;
                }
                let Some(record) = json_record_bytes(line) else {
                    continue;
                };
                let summary = if record["$set"].is_object() {
                    record["$set"]["summary"].as_str()
                } else if record["sessionId"].is_string() && record.get("id").is_none() {
                    record["summary"].as_str()
                } else {
                    None
                };
                if let Some(summary) = summary {
                    conversation.summary = Some(summary.to_owned());
                }
            }
        }
        conversation
    } else {
        if file.size > MAX_JSON_SUMMARY_BYTES {
            return None;
        }
        from_document(file.path)?
    };
    if conversation.kind.as_deref() == Some("subagent") {
        return None;
    }
    let messages = imported(&conversation.messages);
    if messages.is_empty() {
        return None;
    }
    let model = conversation
        .messages
        .iter()
        .filter(|message| message.kind == "gemini")
        .filter_map(|message| message.model.as_deref().map(str::trim))
        .find(|model| !model.is_empty())
        .map(str::to_owned);
    let cwd = conversation_cwd(file.path, &conversation);
    let provider_session_id = conversation.session_id.take().filter(|id| !id.is_empty())?;
    let started_at = conversation.start_time.take();
    let title = conversation
        .summary
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(str::to_owned);
    Some(ImportSummary {
        provider_session_id,
        cwd,
        started_at,
        model,
        preview: messages
            .into_iter()
            .find(|(role, _)| *role == ImportRole::User)
            .map(|(_, text)| text),
        title,
    })
}

fn transcript(path: &Path) -> ImportedTranscript {
    let conversation = if is_jsonl(path) {
        from_lines(read_lines(path, u64::MAX))
    } else {
        from_document(path)
    };
    let Some(conversation) =
        conversation.filter(|conversation| conversation.kind.as_deref() != Some("subagent"))
    else {
        return ImportedTranscript::default();
    };
    ImportedTranscript {
        messages: imported(&conversation.messages),
        provider_session_id: conversation.session_id,
    }
}
