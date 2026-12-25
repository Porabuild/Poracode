//! Tool rows of one OpenCode session.
//!
//! The server names a tool and sends its input, progress and result apart from
//! each other. The pane titles and renders a row from its own fields, so each
//! call is kept here and its whole row is published on every change.

use serde_json::Map;

use super::acp_tool_calls::diff_counts;
use super::opencode_subagents::UNFINISHED;
use super::*;

const MAX_CALLS: usize = 512;
/// Tool paths listed in a script row's title before the rest fold into "+N".
const SCRIPT_CALLS_SHOWN: usize = 3;

/// Assistant message and tool call id.
type CallKey = (String, String);

/// The open and settled calls of one session. `None` marks a settled call, so
/// that what the server still reports about it draws no second row.
#[derive(Default)]
pub(super) struct OpenCodeTools(BTreeMap<CallKey, Option<Call>>);

struct Call {
    item_id: String,
    name: String,
    status: &'static str,
    input: Option<Value>,
    progress: Map<String, Value>,
    result: Option<Value>,
    images: Vec<String>,
    error: Option<String>,
    /// Tools a Code Mode script called.
    script_calls: Vec<String>,
}

impl OpenCodeTools {
    /// Follows one `session.tool.*` event.
    pub(super) fn event(
        &mut self,
        kind: &str,
        data: &Value,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        let Some(tool) = data["id"].as_str() else {
            return;
        };
        let message = data["assistantMessageID"].as_str().unwrap_or_default();
        let key = (message.to_owned(), tool.to_owned());
        if self.0.len() >= MAX_CALLS && !self.0.contains_key(&key) {
            self.0.retain(|_, call| call.is_some());
            if self.0.len() >= MAX_CALLS {
                return;
            }
        }
        let is_new = match self.0.get(&key) {
            Some(None) => return,
            Some(Some(_)) => false,
            // Progress never opens a row on its own.
            None if kind == "session.tool.progress" => return,
            None => true,
        };
        let slot = self.0.entry(key).or_default();
        let call = slot.get_or_insert_with(|| Call {
            item_id: format!("tool-{}", Uuid::new_v4()),
            name: data["name"]
                .as_str()
                .filter(|name| !name.is_empty())
                .unwrap_or("tool")
                .to_owned(),
            status: "running",
            input: None,
            progress: Map::new(),
            result: None,
            images: Vec::new(),
            error: None,
            script_calls: Vec::new(),
        });
        match kind {
            "session.tool.input.started" if is_new => {}
            "session.tool.input.ended" => {
                if let Some(input) = data["text"]
                    .as_str()
                    .and_then(|text| serde_json::from_str::<Value>(text).ok())
                    .filter(Value::is_object)
                {
                    call.input = Some(input);
                }
            }
            "session.tool.called" => {
                if data["input"].is_object() {
                    call.input = Some(data["input"].clone());
                }
            }
            "session.tool.progress" => {
                if !call.absorb_progress(&data["metadata"]) {
                    return;
                }
            }
            "session.tool.success" | "session.tool.failed" => {
                call.status = "success";
                if kind == "session.tool.failed" {
                    call.status = "error";
                    call.error = Some(opencode_error_text(&data["error"]).to_owned());
                }
                call.absorb_content(&data["content"]);
                call.absorb_progress(&data["metadata"]);
                call.absorb_script_calls(&data["metadata"]);
            }
            _ => return,
        }
        let done = call.status != "running";
        if is_new {
            mapper.close_assistant(sink);
            mapper.close_reasoning(sink);
            sink.on_runtime_event(json!({
                "type":"item.started","threadId":mapper.thread_id,"itemId":call.item_id,
                "itemType":call.item_type(),"payload":call.payload(),
            }));
        }
        if done || !is_new {
            sink.on_runtime_event(json!({
                "type": if done { "item.completed" } else { "item.updated" },
                "threadId":mapper.thread_id,"itemId":call.item_id,"payload":call.payload(),
            }));
        }
        if done {
            *slot = None;
        }
    }

    /// Fails the calls of a message that never returned, or of every message.
    pub(super) fn close(
        &mut self,
        message: Option<&str>,
        thread_id: &str,
        sink: &dyn ProviderEventSink,
    ) {
        for (key, slot) in &mut self.0 {
            if message.is_some_and(|message| message != key.0) {
                continue;
            }
            let Some(mut call) = slot.take() else {
                continue;
            };
            call.status = "error";
            call.error = Some(UNFINISHED.to_owned());
            sink.on_runtime_event(json!({
                "type":"item.completed","threadId":thread_id,"itemId":call.item_id,
                "payload":call.payload(),
            }));
        }
    }
}

impl Call {
    fn item_type(&self) -> &'static str {
        // Only native tool names imply a row of their own; plugin names are opaque.
        match self.tool().as_str() {
            "bash" | "shell" | "command" => "command_execution",
            "create" | "edit" | "write" | "patch" | "apply_patch" | "multiedit" | "delete"
            | "rm" => "file_change",
            "webfetch" | "websearch" => "web_search",
            _ => "tool_call",
        }
    }

    fn tool(&self) -> String {
        self.name.trim().to_ascii_lowercase()
    }

    fn input(&self, keys: &[&str]) -> Option<&str> {
        first_text(self.input.as_ref()?, keys)
    }

    fn payload(&self) -> Value {
        let tool = self.tool();
        let kind = tool_kind(&tool);
        let title = self.title(&tool);
        let mut payload = json!({"name":title,"status":self.status});
        if title != self.name {
            payload["title"] = json!(title);
        }
        if let Some(kind) = kind {
            payload["kind"] = json!(kind);
        }
        let location = match tool.as_str() {
            "read" | "view" => self.input(&["filePath", "file_path", "path"]),
            "grep" | "search" => self.input(&["path"]),
            _ => None,
        };
        if let Some(path) = location {
            payload["locations"] = json!([{"path":path}]);
        }
        if let Some(input) = &self.input {
            payload["args"] = input.clone();
        }
        if let Some(result) = &self.result {
            payload["result"] = result.clone();
        }
        // The user's own attachment is not echoed back to them.
        let echoes = kind == Some("read")
            && self
                .input(&["filePath", "file_path", "path"])
                .is_some_and(is_attachment_path);
        if !self.images.is_empty() && !echoes {
            payload["images"] = json!(self.images);
        }
        if let Some(error) = &self.error {
            payload["errorMessage"] = json!(error);
            // Most rows show only the result.
            if self.result.is_none() {
                payload["result"] = json!(error);
            }
        }
        if !self.progress.is_empty() {
            payload["progress"] = Value::Object(self.progress.clone());
        }
        if tool == "skill" {
            payload["name"] = json!("Skill");
            if let Some(skill) = self.input(&["id", "name"]) {
                payload["title"] = json!(format!("Skill: {skill}"));
                let mut args = json!({"skill":skill});
                if let Some(input) = self.input.as_ref().and_then(Value::as_object) {
                    for (key, value) in input {
                        args[key] = value.clone();
                    }
                }
                payload["args"] = args;
            }
        }
        match self.item_type() {
            "command_execution" => {
                payload["command"] = json!(self.input(&["command", "cmd"]).unwrap_or_default());
                if let Some(cwd) = self.input(&["cwd"]) {
                    payload["cwd"] = json!(cwd);
                }
            }
            "file_change" => {
                // Edit and write results are prose, so the row keeps the tool name.
                payload["name"] = json!(self.name);
                payload["path"] = json!(
                    self.input(&["filePath", "file_path", "path"])
                        .unwrap_or_default()
                );
                let counts = (self.status != "error")
                    .then(|| {
                        self.result
                            .as_ref()
                            .and_then(diff_counts)
                            .or_else(|| self.input.as_ref().and_then(diff_counts))
                    })
                    .flatten();
                if let Some((added, removed)) = counts {
                    payload["diffSummary"] = json!({"added":added,"removed":removed});
                }
            }
            "web_search" => {
                payload["query"] = json!(self.input(&["query", "q", "url"]).unwrap_or_default());
            }
            _ => {}
        }
        payload
    }

    fn title(&self, tool: &str) -> String {
        let (keys, fallback): (&[&str], &str) = match tool {
            "read" | "view" => (&["filePath", "file_path", "path"], "Read"),
            "glob" => (&["pattern", "glob"], "Glob"),
            "grep" | "search" => (&["pattern", "query", "needle"], "Search"),
            "webfetch" => (&["url"], "Fetch"),
            "execute" => return self.script_title(),
            // Identifiers that are not labels.
            "question" => (&[], "Question"),
            "todowrite" => (&[], "Update todo list"),
            "generate_image" | "image_generate" | "experimental_image_generate" => {
                (&[], "Generate image")
            }
            "generate_video" => (&[], "Generate video"),
            "get_goal" => (&[], "Get goal"),
            "create_goal" => (&[], "Create goal"),
            "set_goal" => (&[], "Set goal"),
            "update_goal" => (&[], "Update goal"),
            "update_goal_plan" => (&[], "Update goal plan"),
            "update_goal_status" => (&[], "Update goal status"),
            "update_goal_objective" => (&[], "Update goal objective"),
            "stop_goal" => (&[], "Stop goal"),
            "replace_goal" => (&[], "Replace goal"),
            "clear_goal" => (&[], "Clear goal"),
            "list_all_goals" => (&[], "List goals"),
            "get_goal_history" => (&[], "Get goal history"),
            _ => return self.name.clone(),
        };
        self.input(keys).unwrap_or(fallback).to_owned()
    }

    /// A script's arguments are code, so its calls title the row.
    fn script_title(&self) -> String {
        if self.script_calls.is_empty() {
            return "Execute".to_owned();
        }
        let shown = self.script_calls.len().min(SCRIPT_CALLS_SHOWN);
        let mut title = format!("Execute: {}", self.script_calls[..shown].join(", "));
        if self.script_calls.len() > shown {
            title.push_str(&format!(" +{}", self.script_calls.len() - shown));
        }
        title
    }

    /// Text parts become the result; files stay blocks beside them.
    fn absorb_content(&mut self, content: &Value) {
        let Some(content) = content.as_array().filter(|content| !content.is_empty()) else {
            return;
        };
        let mut texts = Vec::new();
        let mut files = Vec::new();
        for entry in content {
            if entry["type"] == "text"
                && let Some(text) = entry["text"].as_str()
            {
                texts.push(text.to_owned());
            } else if entry["type"] == "file"
                && let Some(uri) = entry["uri"].as_str()
            {
                let mime = entry["mime"].as_str();
                let video = is_chat_video(uri, mime);
                let mut file = json!({
                    "type": if video { "resource_link" } else { "file" },
                    "uri": uri,
                });
                if let Some(mime) = mime {
                    file[if video { "mimeType" } else { "mime" }] = json!(mime);
                }
                if let Some(name) = entry["name"].as_str() {
                    file["name"] = json!(name);
                }
                files.push(file);
                // Inline pictures show without a fetch.
                if uri
                    .get(..11)
                    .is_some_and(|head| head.eq_ignore_ascii_case("data:image/"))
                {
                    self.images.push(uri.to_owned());
                }
            } else {
                texts.push(entry.to_string());
            }
        }
        self.result = Some(if files.is_empty() {
            json!(texts.join("\n"))
        } else {
            if !texts.is_empty() {
                files.insert(0, json!({"type":"text","text":texts.join("\n")}));
            }
            Value::Array(files)
        });
    }

    /// Keeps the metadata the pane knows. Returns whether there was any.
    fn absorb_progress(&mut self, metadata: &Value) -> bool {
        let mut found = false;
        let mut put = |key: &str, value: Value| {
            self.progress.insert(key.to_owned(), value);
            found = true;
        };
        for (key, sources) in [
            (
                "description",
                ["description", "message", "title"].as_slice(),
            ),
            ("lastToolName", &["tool", "lastToolName"]),
            ("summary", &["summary"]),
        ] {
            if let Some(text) = first_text(metadata, sources) {
                put(key, json!(text));
            }
        }
        for key in ["tokens", "toolUses", "durationMs", "stepCount"] {
            if let Some(count) = metadata[key].as_f64().filter(|count| *count >= 0.0) {
                put(key, json!(count as u64));
            }
        }
        found
    }

    fn absorb_script_calls(&mut self, metadata: &Value) {
        let mut names: Vec<String> = Vec::new();
        for call in metadata["toolCalls"].as_array().into_iter().flatten() {
            if let Some(name) = first_text(call, &["tool", "name"])
                && !names.iter().any(|known| known == name)
            {
                names.push(name.to_owned());
            }
        }
        if !names.is_empty() {
            self.script_calls = names;
        }
    }
}

fn tool_kind(tool: &str) -> Option<&'static str> {
    match tool {
        "read" | "view" => Some("read"),
        "glob" | "grep" | "search" => Some("search"),
        "webfetch" | "websearch" => Some("fetch"),
        "bash" => Some("execute"),
        "question" | "invalid" => Some("other"),
        _ => None,
    }
}

fn first_text<'a>(source: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .filter_map(|key| source[*key].as_str())
        .map(str::trim)
        .find(|text| !text.is_empty())
}

/// Whether a path points into the folder that holds the user's attachments.
fn is_attachment_path(path: &str) -> bool {
    let path = path.replace('\\', "/").to_ascii_lowercase();
    let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    parts.windows(3).any(|window| {
        let data_dir = window[0]
            .strip_prefix(".poracode")
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(['-', '.']));
        data_dir && window[1] == "attachments"
    })
}

/// Whether the pane can put a file of a result into a video player.
pub(super) fn is_chat_video(uri: &str, mime: Option<&str>) -> bool {
    if uri.chars().any(char::is_control) {
        return false;
    }
    let scheme = uri.split_once(':').filter(|(scheme, _)| {
        scheme.len() > 1
            && scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
    });
    let lower = uri.to_ascii_lowercase();
    if scheme.is_some()
        && !["http://", "https://", "file://", "poracode-local://local/"]
            .iter()
            .any(|prefix| lower.starts_with(prefix))
    {
        return false;
    }
    let path = lower.split(['?', '#']).next().unwrap_or_default();
    mime.is_some_and(|mime| mime.starts_with("video/"))
        || path
            .rsplit_once('.')
            .is_some_and(|(_, ext)| matches!(ext, "mp4" | "webm" | "mov" | "ogv" | "mkv"))
}
