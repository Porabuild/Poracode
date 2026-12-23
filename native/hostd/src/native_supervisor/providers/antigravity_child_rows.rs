//! What one `agy` sub-agent's transcript shows under its row: its thoughts,
//! its tool calls with their results, and how it ended.

use std::collections::{HashSet, VecDeque};

use serde_json::{Map, Value, json};

use super::ProviderEventSink;
use super::antigravity_transcript::{Call, Step};

const MAX_ROWS: usize = 512;
const MAX_STEPS: usize = 4096;
pub(super) const MAX_TEXT_BYTES: usize = 64 * 1024;

/// `text` within the byte cap, cut between characters.
pub(super) fn bounded(text: &str) -> &str {
    let mut end = text.len().min(MAX_TEXT_BYTES);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// A command as one planner step or wire call names it.
#[derive(Clone, Debug)]
pub(super) struct Command {
    pub(super) line: String,
    pub(super) cwd: Option<String>,
}

impl Command {
    pub(super) fn is(&self, other: &Self) -> bool {
        self.line == other.line
            && match (&self.cwd, &other.cwd) {
                (Some(own), Some(theirs)) => own == theirs,
                _ => true,
            }
    }

    pub(super) fn of(call: &Call) -> Option<Self> {
        Some(Self {
            line: call
                .text(&["CommandLine", "command_line", "command"])?
                .to_owned(),
            cwd: call.text(&["Cwd", "working_dir", "cwd"]).map(str::to_owned),
        })
    }
}

/// Where rows go: under the row of their sub-agent.
pub(super) struct Under<'a> {
    pub(super) sink: &'a dyn ProviderEventSink,
    pub(super) thread_id: &'a str,
    pub(super) parent: &'a str,
}

impl Under<'_> {
    fn start(&self, id: &str, item_type: &str, payload: &Map<String, Value>) {
        self.sink.on_runtime_event(json!({
            "type": "item.started", "threadId": self.thread_id, "itemId": id,
            "itemType": item_type, "parentItemId": self.parent, "payload": payload,
        }));
    }

    fn complete(&self, id: &str, payload: Option<&Map<String, Value>>) {
        let mut event = json!({
            "type": "item.completed", "threadId": self.thread_id, "itemId": id,
        });
        if let Some(payload) = payload {
            event["payload"] = json!(payload);
        }
        self.sink.on_runtime_event(event);
    }

    fn delta(&self, id: &str, stream: &str, text: &str) {
        self.sink.on_runtime_event(json!({
            "type": "content.delta", "threadId": self.thread_id, "itemId": id,
            "stream": stream, "delta": text,
        }));
    }
}

struct Row {
    id: String,
    payload: Map<String, Value>,
    command: Option<Command>,
    /// A wire call already stands for this command.
    claimed: bool,
}

#[derive(Default)]
pub(super) struct ChildRows {
    pub(super) steps: u64,
    pub(super) tokens: Option<u64>,
    pub(super) last_tool: Option<String>,
    pub(super) last_description: Option<String>,
    /// What the sub-agent sent to its parent.
    pub(super) report: Option<String>,
    last_text: Option<String>,
    error: Option<String>,
    send_seen: bool,
    send_confirmed: bool,
    open: Vec<Row>,
    /// The rows the next result steps belong to, in call order.
    results: VecDeque<Option<String>>,
    /// The only command of the latest planner step, for `RUN_COMMAND` results.
    only_command: Option<String>,
    seen: HashSet<i64>,
    rows: usize,
}

/// Result text without its timing header and error wrapper.
fn result_text(content: &str, failed: bool) -> &str {
    let mut text = content;
    for header in ["Created At:", "Completed At:"] {
        if let Some(rest) = text.strip_prefix(header) {
            text = rest.split_once('\n').map_or("", |(_, rest)| rest);
        }
    }
    if failed {
        text = text
            .strip_prefix("Encountered error in step execution:")
            .unwrap_or(text);
    }
    bounded(text.trim())
}

/// The item type and payload of one child tool call.
fn describe(call: &Call) -> (&'static str, Map<String, Value>) {
    let said = call.text(&["toolSummary", "toolAction"]);
    let path = call.text(&[
        "AbsolutePath",
        "absolute_path",
        "TargetFile",
        "Path",
        "path",
        "file_path",
        "DirectoryPath",
        "File",
    ]);
    let mut args = call.args.clone();
    args.insert("_toolName".to_owned(), json!(call.name));
    let mut payload = Map::new();
    let mut put = |key: &str, value: Value| {
        payload.insert(key.to_owned(), value);
    };
    let item_type;
    let title;
    match call.name.as_str() {
        "view_file" | "read_file" | "client_view_file" | "list_dir" | "view_file_outline"
        | "view_code_item" => {
            item_type = "tool_call";
            title = said
                .map(str::to_owned)
                .or_else(|| path.map(|path| format!("Read {path}")));
            put("kind", json!("read"));
            if let Some(path) = path {
                args.insert("path".to_owned(), json!(path));
                put("locations", json!([{ "path": path }]));
            }
        }
        "write_to_file"
        | "replace_file_content"
        | "multi_replace_file_content"
        | "client_edit_file" => {
            item_type = "file_change";
            title = said
                .map(str::to_owned)
                .or_else(|| path.map(|path| format!("Edit {path}")));
            put("path", json!(path.unwrap_or_default()));
            put("changeKind", json!("edit"));
        }
        "run_command" | "command_status" | "send_command_input" => {
            item_type = "command_execution";
            let command = Command::of(call);
            title = command
                .as_ref()
                .map(|command| command.line.clone())
                .or_else(|| said.map(str::to_owned));
            if let Some(command) = command {
                put("command", json!(command.line));
                if let Some(cwd) = command.cwd {
                    put("cwd", json!(cwd));
                }
            }
        }
        "grep_search" | "find_by_name" => {
            item_type = "tool_call";
            let query = call.text(&["Query", "Pattern"]);
            title = said
                .map(str::to_owned)
                .or_else(|| query.map(|query| format!("Search: {query}")));
            put("kind", json!("search"));
        }
        _ => {
            item_type = "tool_call";
            title = said.map(str::to_owned);
            put("kind", json!("other"));
        }
    }
    let title = title.unwrap_or_else(|| call.name.clone());
    put("name", json!(title));
    put("title", json!(title));
    put("args", Value::Object(args));
    put("status", json!("running"));
    (item_type, payload)
}

impl ChildRows {
    /// Whether the sub-agent has delivered its report to the parent.
    pub(super) fn reported(&self) -> bool {
        self.send_seen && self.send_confirmed
    }

    /// The best account of how it ended.
    pub(super) fn outcome_text(&self) -> Option<&str> {
        self.report
            .as_deref()
            .or(self.last_text.as_deref())
            .or(self.error.as_deref())
    }

    /// Shows one transcript step. Returns whether the progress changed.
    pub(super) fn apply(
        &mut self,
        step: &Step,
        under: &Under<'_>,
        shown_on_wire: &mut Vec<Command>,
    ) -> bool {
        let result = matches!(step.kind.as_str(), "GENERIC" | "ERROR_MESSAGE")
            && matches!(
                step.status.as_str(),
                "" | "DONE" | "ERROR" | "FAILED" | "RUNNING"
            );
        // A step still streaming is written again when it is done.
        if !result && !matches!(step.status.as_str(), "" | "DONE") {
            return false;
        }
        if self.seen.len() >= MAX_STEPS || !self.seen.insert(step.index) {
            return false;
        }
        match step.kind.as_str() {
            "PLANNER_RESPONSE" => self.planner(step, under, shown_on_wire),
            "GENERIC" | "ERROR_MESSAGE" if result => {
                if step.content.contains("Message sent to ") {
                    self.send_confirmed = true;
                }
                if step.kind == "ERROR_MESSAGE" && !step.content.trim().is_empty() {
                    self.error = Some(bounded(step.content.trim()).to_owned());
                }
                if let Some(Some(id)) = self.results.pop_front() {
                    let failed = step.kind == "ERROR_MESSAGE"
                        || matches!(step.status.as_str(), "ERROR" | "FAILED");
                    self.finish(&id, step, failed, under);
                }
                false
            }
            "RUN_COMMAND" => {
                if let Some(id) = self.only_command.take() {
                    self.results.clear();
                    self.finish(&id, step, false, under);
                }
                false
            }
            _ => {
                self.results.clear();
                false
            }
        }
    }

    fn planner(
        &mut self,
        step: &Step,
        under: &Under<'_>,
        shown_on_wire: &mut Vec<Command>,
    ) -> bool {
        self.results.clear();
        self.only_command = None;
        let mut changed = false;
        if step.tokens > 0 && self.tokens != Some(step.tokens) {
            self.tokens = Some(step.tokens);
            changed = true;
        }
        let thinking = bounded(step.thinking.trim());
        if !thinking.is_empty() && self.rows < MAX_ROWS {
            self.rows += 1;
            let id = format!("{}/{}:thought", under.parent, step.index);
            under.start(&id, "reasoning", &Map::new());
            under.delta(&id, "reasoning_text", thinking);
            under.complete(&id, None);
        }
        let mut commands = Vec::new();
        for (index, call) in step.calls.iter().enumerate() {
            if call.name == "send_message" {
                if let Some(message) = call.text(&["Message", "message"]) {
                    self.report = Some(bounded(message).to_owned());
                }
                self.send_seen = true;
                self.results.push_back(None);
                continue;
            }
            let (item_type, payload) = describe(call);
            self.steps += 1;
            self.last_tool = Some(call.name.clone());
            self.last_description = call
                .text(&["toolAction", "toolSummary"])
                .or_else(|| payload.get("title").and_then(Value::as_str))
                .map(str::to_owned);
            changed = true;
            let command = (call.name == "run_command")
                .then(|| Command::of(call))
                .flatten();
            // A row the wire already shows is counted, not repeated.
            if let Some(command) = &command
                && let Some(at) = shown_on_wire.iter().position(|shown| shown.is(command))
            {
                shown_on_wire.remove(at);
                self.results.push_back(None);
                continue;
            }
            if self.rows >= MAX_ROWS {
                self.results.push_back(None);
                continue;
            }
            self.rows += 1;
            let id = format!("{}/{}:{index}", under.parent, step.index);
            under.start(&id, item_type, &payload);
            if command.is_some() {
                commands.push(id.clone());
            }
            self.results.push_back(Some(id.clone()));
            self.open.push(Row {
                id,
                payload,
                command,
                claimed: false,
            });
        }
        if step.calls.is_empty() && !step.content.trim().is_empty() {
            self.last_text = Some(bounded(step.content.trim()).to_owned());
        }
        if commands.len() == 1 {
            self.only_command = commands.pop();
        }
        changed
    }

    fn finish(&mut self, id: &str, step: &Step, failed: bool, under: &Under<'_>) {
        let Some(at) = self.open.iter().position(|row| row.id == id) else {
            return;
        };
        let mut row = self.open.remove(at);
        let failed = failed || step.exit_code.is_some_and(|code| code != 0);
        let text = result_text(&step.content, failed);
        if !text.is_empty() {
            row.payload.insert("result".to_owned(), json!(text));
        }
        if let Some(code) = step.exit_code {
            row.payload.insert("exitCode".to_owned(), json!(code));
        }
        let status = if failed { "error" } else { "success" };
        row.payload.insert("status".to_owned(), json!(status));
        under.complete(&row.id, Some(&row.payload));
    }

    /// Settles the rows still running, when the sub-agent ends.
    pub(super) fn close(&mut self, under: &Under<'_>, failed: bool) {
        let status = if failed { "error" } else { "success" };
        for mut row in self.open.drain(..) {
            row.payload.insert("status".to_owned(), json!(status));
            under.complete(&row.id, Some(&row.payload));
        }
        self.results.clear();
        self.only_command = None;
    }

    /// The running rows of exactly this command that no wire call stands for.
    pub(super) fn waiting_for(&self, command: &Command) -> Vec<String> {
        self.open
            .iter()
            .filter(|row| !row.claimed)
            .filter(|row| row.command.as_ref().is_some_and(|own| own.is(command)))
            .map(|row| row.id.clone())
            .collect()
    }

    pub(super) fn claim(&mut self, id: &str) {
        if let Some(row) = self.open.iter_mut().find(|row| row.id == id) {
            row.claimed = true;
        }
    }

    /// Ends a row the wire reported as refused or failed.
    pub(super) fn fail(&mut self, id: &str, under: &Under<'_>) {
        if let Some(at) = self.open.iter().position(|row| row.id == id) {
            let mut row = self.open.remove(at);
            row.payload.insert("status".to_owned(), json!("error"));
            under.complete(&row.id, Some(&row.payload));
        }
    }
}
