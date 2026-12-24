//! A workflow agent's saved transcript (`agent-<id>.jsonl`) as the runtime
//! events a live chat produces, so the agent's chat renders like any other:
//! streamed text and reasoning, typed tool rows and their results.
//!
//! The file is append-only and re-read on every poll, so item ids are numbered
//! in order of first appearance and stay the same between reads.

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value, json};

use super::super::providers::edit_line_counts;

/// Longest tool input quoted in a tool row that has no better label.
const MAX_SUMMARY_CHARS: usize = 300;

pub(super) fn agent_chat_events(
    thread_id: &str,
    agent_id: &str,
    raw: &str,
    agent_finished: bool,
) -> Vec<Value> {
    let mut chat = Chat {
        thread_id,
        agent_id,
        events: Vec::new(),
        items: 0,
        open: Vec::new(),
        plan: Plan::default(),
    };
    for line in raw.lines() {
        let Ok(record) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        let content = &record["message"]["content"];
        match record["type"].as_str() {
            Some("user") => chat.user(content),
            Some("assistant") => chat.assistant(content),
            _ => {}
        }
    }
    if agent_finished {
        // Nothing more is coming for a tool that never got its result.
        for tool in std::mem::take(&mut chat.open) {
            let payload = tool.payload(Status::Success, None, Vec::new());
            chat.complete_with(&tool.item_id, payload);
        }
    }
    chat.events
}

#[derive(Clone, Copy, PartialEq)]
enum Status {
    Running,
    Success,
    Error,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Success => "success",
            Self::Error => "error",
        }
    }
}

/// A tool call still waiting for its result.
struct Tool {
    item_id: String,
    use_id: String,
    name: String,
    item_type: &'static str,
    input: Value,
}

impl Tool {
    fn payload(&self, status: Status, result: Option<&str>, images: Vec<String>) -> Value {
        let mut payload = Map::new();
        let mut put = |key: &str, value: Value| {
            payload.insert(key.to_owned(), value);
        };
        // Only the generic rows carry their result; commands stream it.
        let failed = status == Status::Error;
        match self.item_type {
            "command_execution" => put(
                "command",
                match self.input["command"].as_str() {
                    Some(command) => json!(command),
                    None => json!(summarize(&self.name, &self.input)),
                },
            ),
            "web_search" => put(
                "query",
                match self.input["query"].as_str() {
                    Some(query) => json!(query),
                    None => json!(summarize(&self.name, &self.input)),
                },
            ),
            "plan" => put("steps", Value::Array(todo_steps(&self.input))),
            "file_change" => {
                put("name", json!(self.name));
                put("path", json!(file_path(&self.input).unwrap_or_default()));
                put("changeKind", json!(change_kind(&self.name)));
                if !failed && let Some((added, removed)) = edit_line_counts(&self.input) {
                    put("diffSummary", json!({ "added": added, "removed": removed }));
                }
                put("args", self.input.clone());
                if let Some(result) = result {
                    put("result", json!(result));
                }
            }
            _ => {
                put("name", json!(self.name));
                if matches!(self.name.to_lowercase().as_str(), "read" | "notebookread") {
                    put("kind", json!("read"));
                }
                put("args", self.input.clone());
                if let Some(result) = result {
                    put("result", json!(result));
                }
                if !images.is_empty() {
                    put("images", json!(images));
                }
                put("status", json!(status.as_str()));
                if is_sub_agent(&self.name.to_lowercase()) {
                    put("isSubAgent", json!(true));
                }
            }
        }
        if failed {
            put("status", json!(status.as_str()));
            if let Some(result) = result {
                put("result", json!(result));
            }
        }
        Value::Object(payload)
    }
}

struct Chat<'a> {
    thread_id: &'a str,
    agent_id: &'a str,
    events: Vec<Value>,
    items: usize,
    open: Vec<Tool>,
    plan: Plan,
}

impl Chat<'_> {
    fn next_item(&mut self) -> String {
        self.items += 1;
        format!("wfa-{}-{}", self.agent_id, self.items)
    }

    fn started(&mut self, item_id: &str, item_type: &str, payload: Option<Value>) {
        let mut event = json!({ "type": "item.started", "threadId": self.thread_id,
            "itemId": item_id, "itemType": item_type });
        if let Some(payload) = payload {
            event["payload"] = payload;
        }
        self.events.push(event);
    }

    fn updated(&mut self, item_id: &str, payload: Value) {
        self.events
            .push(json!({ "type": "item.updated", "threadId": self.thread_id,
            "itemId": item_id, "payload": payload }));
    }

    fn delta(&mut self, item_id: &str, stream: &str, text: &str) {
        self.events
            .push(json!({ "type": "content.delta", "threadId": self.thread_id,
            "itemId": item_id, "stream": stream, "delta": text }));
    }

    fn completed(&mut self, item_id: &str) {
        self.events.push(
            json!({ "type": "item.completed", "threadId": self.thread_id, "itemId": item_id }),
        );
    }

    fn complete_with(&mut self, item_id: &str, payload: Value) {
        self.updated(item_id, payload);
        self.completed(item_id);
    }

    /// One whole block of assistant text or reasoning.
    fn text_item(&mut self, item_type: &str, stream: &str, text: &str) {
        if text.is_empty() {
            return;
        }
        let item_id = self.next_item();
        self.started(&item_id, item_type, None);
        self.delta(&item_id, stream, text);
        self.completed(&item_id);
    }

    /// The agent's prompt, and the results of the tools it called.
    fn user(&mut self, content: &Value) {
        if let Some(text) = prompt_text(content) {
            let item_id = self.next_item();
            self.started(
                &item_id,
                "user_message",
                Some(json!({ "content": [{ "kind": "text", "text": text }] })),
            );
            self.completed(&item_id);
        }
        for block in content.as_array().into_iter().flatten() {
            if block["type"] == "tool_result" {
                self.tool_result(block);
            }
        }
    }

    fn tool_result(&mut self, block: &Value) {
        let Some(use_id) = block["tool_use_id"].as_str() else {
            return;
        };
        let text = block_text(&block["content"]);
        let Some(index) = self.open.iter().position(|tool| tool.use_id == use_id) else {
            self.plan.bind(use_id, &text);
            return;
        };
        let tool = self.open.remove(index);
        let status = if block["is_error"] == true {
            Status::Error
        } else {
            Status::Success
        };
        let stream = match tool.item_type {
            "command_execution" => Some("command_output"),
            "file_change" => Some("file_change_output"),
            _ => None,
        };
        if let Some(stream) = stream
            && !text.is_empty()
        {
            self.delta(&tool.item_id, stream, &text);
        }
        // Commands, searches and plans show their output through the stream or
        // not at all.
        let carries_result = !matches!(tool.item_type, "command_execution" | "web_search" | "plan");
        let images = if reads_attachment(&tool.name, &tool.input) {
            Vec::new()
        } else {
            inline_images(&block["content"])
        };
        let payload = tool.payload(status, carries_result.then_some(text.as_str()), images);
        self.complete_with(&tool.item_id, payload);
    }

    fn assistant(&mut self, content: &Value) {
        if let Some(text) = content.as_str() {
            self.text_item("assistant_message", "assistant_text", text);
            return;
        }
        for block in content.as_array().into_iter().flatten() {
            match block["type"].as_str() {
                Some("text") => self.text_item(
                    "assistant_message",
                    "assistant_text",
                    block["text"].as_str().unwrap_or_default(),
                ),
                Some("thinking") => {
                    self.text_item("reasoning", "reasoning_text", &block_text(block));
                }
                Some("tool_use" | "server_tool_use" | "mcp_tool_use") => self.tool_use(block),
                _ => {}
            }
        }
    }

    fn tool_use(&mut self, block: &Value) {
        let name = block["name"].as_str().unwrap_or("Tool");
        // The question is shown by its own request, not as a tool row.
        if name == "AskUserQuestion" {
            return;
        }
        let input = if block["input"].is_object() {
            block["input"].clone()
        } else {
            json!({})
        };
        let use_id = block["id"].as_str().unwrap_or_default();
        if !use_id.is_empty() && self.open.iter().any(|tool| tool.use_id == use_id) {
            return;
        }
        if matches!(name, "TodoWrite" | "TaskCreate" | "TaskUpdate" | "TaskStop") {
            // These feed one plan item instead of a row each.
            if self.plan.apply(name, use_id, &input) {
                self.emit_plan();
            }
            if name == "TaskCreate" {
                self.plan.pending.insert(use_id.to_owned());
            }
            return;
        }
        let tool = Tool {
            item_id: self.next_item(),
            use_id: use_id.to_owned(),
            name: name.to_owned(),
            item_type: item_type(name),
            input,
        };
        let payload = tool.payload(Status::Running, None, Vec::new());
        self.started(&tool.item_id, tool.item_type, Some(payload));
        self.open.push(tool);
    }

    fn emit_plan(&mut self) {
        let payload = json!({ "steps": self.plan.steps() });
        match self.plan.item_id.clone() {
            Some(item_id) => self.updated(&item_id, payload),
            None => {
                let item_id = self.next_item();
                self.started(&item_id, "plan", Some(payload));
                self.plan.item_id = Some(item_id);
            }
        }
    }
}

/// The one plan item the todo and task tools keep current.
#[derive(Default)]
struct Plan {
    item_id: Option<String>,
    /// Key, description, status; in the order the tasks appeared.
    tasks: Vec<(String, String, String)>,
    /// `TaskCreate` calls whose assigned task id has not been read yet.
    pending: HashSet<String>,
    /// Assigned task id to task key.
    ids: HashMap<String, String>,
}

impl Plan {
    fn steps(&self) -> Vec<Value> {
        self.tasks
            .iter()
            .map(|(_, step, status)| json!({ "step": step, "status": status }))
            .collect()
    }

    /// Whether the plan changed.
    fn apply(&mut self, name: &str, use_id: &str, input: &Value) -> bool {
        let text = |key: &str| {
            input[key]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
        };
        let subject = || text("subject").or_else(|| text("description"));
        let task_id = || text("taskId").or_else(|| text("task_id"));
        match name {
            "TodoWrite" => {
                self.ids.clear();
                self.tasks = todo_steps(input)
                    .into_iter()
                    .enumerate()
                    .map(|(index, step)| {
                        let part = |key: &str| step[key].as_str().unwrap_or_default().to_owned();
                        (format!("todo:{index}"), part("step"), part("status"))
                    })
                    .collect();
                true
            }
            "TaskCreate" => {
                subject().is_some_and(|step| self.upsert(use_id, Some(step), Some("pending")))
            }
            "TaskUpdate" => {
                let Some(id) = task_id() else {
                    return false;
                };
                let key = self.ids.get(id).cloned();
                if input["status"] == "deleted" {
                    let before = self.tasks.len();
                    let key = key.unwrap_or_else(|| format!("task:{id}"));
                    self.tasks.retain(|task| task.0 != key);
                    return self.tasks.len() != before;
                }
                let status = step_status(&input["status"]);
                let step = subject();
                if status.is_none() && step.is_none() {
                    return false;
                }
                self.upsert(&key.unwrap_or_else(|| format!("task:{id}")), step, status)
            }
            _ => task_id()
                .and_then(|id| self.ids.get(id).cloned())
                .is_some_and(|key| self.upsert(&key, None, Some("completed"))),
        }
    }

    fn upsert(&mut self, key: &str, step: Option<&str>, status: Option<&str>) -> bool {
        if let Some(task) = self.tasks.iter_mut().find(|task| task.0 == key) {
            let step = step.unwrap_or(&task.1).to_owned();
            let status = status.unwrap_or(&task.2).to_owned();
            let changed = step != task.1 || status != task.2;
            task.1 = step;
            task.2 = status;
            return changed;
        }
        let step = match step {
            Some(step) => step.to_owned(),
            None => match key.strip_prefix("task:") {
                Some(id) => format!("Task {id}"),
                None => "Task".to_owned(),
            },
        };
        let status = status.unwrap_or("pending").to_owned();
        self.tasks.push((key.to_owned(), step, status));
        true
    }

    /// Learn the id a `TaskCreate` result assigned, so later calls find it.
    fn bind(&mut self, use_id: &str, result: &str) {
        if self.pending.remove(use_id)
            && let Some(id) = created_task_id(result)
        {
            // A created task is keyed by the call that created it.
            self.ids.insert(id, use_id.to_owned());
        }
    }
}

/// `Task #3 created successfully`, or a JSON object naming the id.
fn created_task_id(result: &str) -> Option<String> {
    let text = result.trim();
    if let Ok(value) = serde_json::from_str::<Value>(text) {
        return ["task_id", "taskId", "id"]
            .iter()
            .find_map(|key| match &value[*key] {
                Value::String(id) if !id.is_empty() => Some(id.clone()),
                Value::Number(id) => Some(id.to_string()),
                _ => None,
            });
    }
    // ASCII lowering keeps the byte offsets.
    let lower = text.to_ascii_lowercase();
    let rest = &text[lower.find("task ")? + "task ".len()..];
    let rest = rest.strip_prefix('#').unwrap_or(rest);
    let end = rest
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
        .unwrap_or(rest.len());
    let (id, tail) = rest.split_at(end);
    (!id.is_empty()
        && tail
            .trim_start()
            .to_ascii_lowercase()
            .starts_with("created"))
    .then(|| id.to_owned())
}

fn step_status(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|status| matches!(*status, "pending" | "in_progress" | "completed"))
}

fn todo_steps(input: &Value) -> Vec<Value> {
    input["todos"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|todo| todo.is_object())
        .map(|todo| {
            let step = todo["content"]
                .as_str()
                .map(str::trim)
                .filter(|step| !step.is_empty())
                .unwrap_or("Task");
            let status = step_status(&todo["status"]).unwrap_or("pending");
            json!({ "step": step, "status": status })
        })
        .collect()
}

fn is_mcp(name: &str) -> bool {
    name.strip_prefix("mcp__")
        .is_some_and(|rest| rest.contains("__"))
        || name.contains("-mcp-server-")
}

fn is_sub_agent(name: &str) -> bool {
    !is_mcp(name)
        && (matches!(name, "task" | "workflow" | "agent")
            || name.contains("subagent")
            || name.contains("sub-agent"))
}

fn item_type(tool_name: &str) -> &'static str {
    let name = tool_name.to_lowercase();
    let has = |parts: &[&str]| parts.iter().any(|part| name.contains(part));
    if has(&["todo"]) {
        "plan"
    } else if is_sub_agent(&name)
        || (!is_mcp(&name) && matches!(name.as_str(), "sendmessage" | "send_message"))
        || matches!(
            name.as_str(),
            "exitplanmode" | "exit_plan_mode" | "enterplanmode" | "enter_plan_mode"
        )
    {
        "tool_call"
    } else if has(&["bash", "shell", "command", "terminal"]) {
        "command_execution"
    } else if matches!(
        name.as_str(),
        "edit" | "write" | "multiedit" | "notebookedit"
    ) || has(&["patch", "replace"])
    {
        "file_change"
    } else if matches!(name.as_str(), "websearch" | "webfetch") {
        "web_search"
    } else if has(&["mcp"]) {
        "mcp_tool_call"
    } else if has(&["image"]) {
        "image_view"
    } else {
        "dynamic_tool_call"
    }
}

fn change_kind(tool_name: &str) -> &'static str {
    let name = tool_name.to_lowercase();
    if name.contains("write") {
        "create"
    } else if name.contains("delete") || name.contains("remove") {
        "delete"
    } else {
        "edit"
    }
}

fn file_path(input: &Value) -> Option<&str> {
    ["path", "file_path", "filePath", "notebook_path"]
        .iter()
        .find_map(|key| input[*key].as_str())
        .map(str::trim)
        .filter(|path| !path.is_empty())
}

fn summarize(tool_name: &str, input: &Value) -> String {
    if let Some(command) = input["command"].as_str() {
        return format!("{tool_name}: {command}");
    }
    if let Some(path) = input["file_path"]
        .as_str()
        .or_else(|| input["path"].as_str())
    {
        return format!("{tool_name}: {path}");
    }
    let serialized = input.to_string();
    if serialized.chars().count() > MAX_SUMMARY_CHARS {
        let head: String = serialized.chars().take(MAX_SUMMARY_CHARS - 3).collect();
        format!("{tool_name}: {head}...")
    } else {
        format!("{tool_name}: {serialized}")
    }
}

/// A user record's own text; tool results in the same record are not prompts.
fn prompt_text(content: &Value) -> Option<String> {
    let joined = match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|block| block["type"] == "text")
            .filter_map(|block| block["text"].as_str())
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    let trimmed = joined.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// The text of a content value, however deeply its blocks nest it.
fn block_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks.iter().map(block_text).collect(),
        Value::Object(block) => match (block.get("text"), block.get("thinking")) {
            (Some(Value::String(text)), _) | (_, Some(Value::String(text))) => text.clone(),
            _ => block.get("content").map(block_text).unwrap_or_default(),
        },
        _ => String::new(),
    }
}

/// Inline images of a tool result, as the chat displays them.
fn inline_images(value: &Value) -> Vec<String> {
    let mut images = Vec::new();
    collect_images(value, &mut images);
    images
}

fn collect_images(value: &Value, images: &mut Vec<String>) {
    if let Some(blocks) = value.as_array() {
        for block in blocks {
            collect_images(block, images);
        }
    } else if value["type"] == "image" {
        let source = &value["source"];
        if source["type"] == "base64"
            && let (Some(media_type), Some(data)) =
                (source["media_type"].as_str(), source["data"].as_str())
            && !data.is_empty()
        {
            images.push(format!("data:{media_type};base64,{data}"));
        }
    } else if !value["content"].is_null() {
        collect_images(&value["content"], images);
    }
}

/// Reading back an image the user attached must not echo it into the chat.
fn reads_attachment(tool_name: &str, input: &Value) -> bool {
    let name = tool_name.to_lowercase();
    if !(name.contains("read") || name.contains("view")) {
        return false;
    }
    file_path(input).is_some_and(|path| {
        let path = path.replace('\\', "/").to_lowercase();
        path.split_once("/.poracode")
            .is_some_and(|(_, rest)| rest.contains("/attachments/"))
    })
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::indexing_slicing)]
mod tests {
    use super::*;

    fn transcript(records: &[Value]) -> String {
        records
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn assistant(content: Value) -> Value {
        json!({ "type": "assistant", "message": { "content": content } })
    }

    fn results(content: Value) -> Value {
        json!({ "type": "user", "message": { "content": content } })
    }

    fn of<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
        events
            .iter()
            .filter(|event| event["type"] == kind)
            .collect()
    }

    #[test]
    fn replies_and_reasoning_arrive_as_the_streams_the_chat_reads() {
        let raw = transcript(&[assistant(json!([
            { "type": "thinking", "thinking": "Check the diff." },
            { "type": "text", "text": "Looks good." },
        ]))]);
        let events = agent_chat_events("t", "a", &raw, true);

        let deltas: Vec<_> = of(&events, "content.delta")
            .iter()
            .map(|event| (event["stream"].clone(), event["delta"].clone()))
            .collect();
        assert_eq!(
            deltas,
            [
                (json!("reasoning_text"), json!("Check the diff.")),
                (json!("assistant_text"), json!("Looks good.")),
            ]
        );
    }

    #[test]
    fn a_result_finishes_the_tool_it_names_with_its_output() {
        let raw = transcript(&[
            assistant(json!([
                { "type": "tool_use", "id": "u1", "name": "Bash", "input": { "command": "ls" } },
                { "type": "tool_use", "id": "u2", "name": "Read", "input": { "file_path": "/r/a.rs" } },
                { "type": "tool_use", "id": "u3", "name": "Edit",
                  "input": { "file_path": "/r/a.rs", "old_string": "a\nb", "new_string": "a\nc\nd" } },
            ])),
            results(json!([{ "type": "tool_result", "tool_use_id": "u1", "content": "a.rs" }])),
            results(json!([
                { "type": "tool_result", "tool_use_id": "u3", "content": "no match", "is_error": true },
                { "type": "tool_result", "tool_use_id": "u2",
                  "content": [{ "type": "text", "text": "fn main() {}" }] },
            ])),
        ]);
        let events = agent_chat_events("t", "a", &raw, false);

        let started = of(&events, "item.started");
        let types: Vec<_> = started.iter().map(|event| &event["itemType"]).collect();
        assert_eq!(
            types,
            ["command_execution", "dynamic_tool_call", "file_change"]
        );
        assert_eq!(started[0]["payload"], json!({ "command": "ls" }));
        assert_eq!(started[1]["payload"]["status"], "running");
        assert_eq!(started[1]["payload"]["kind"], "read");
        assert_eq!(started[2]["payload"]["path"], "/r/a.rs");
        assert_eq!(
            started[2]["payload"]["diffSummary"],
            json!({ "added": 2, "removed": 1 })
        );

        let output = of(&events, "content.delta");
        assert_eq!(output[0]["stream"], "command_output");
        assert_eq!(output[0]["itemId"], started[0]["itemId"]);
        assert_eq!(output[0]["delta"], "a.rs");

        let finished: Vec<_> = of(&events, "item.completed")
            .iter()
            .map(|event| event["itemId"].clone())
            .collect();
        assert_eq!(finished, ["wfa-a-1", "wfa-a-3", "wfa-a-2"]);
        let updated = of(&events, "item.updated");
        assert_eq!(updated[1]["payload"]["status"], "error");
        assert_eq!(updated[1]["payload"]["result"], "no match");
        assert!(updated[1]["payload"]["diffSummary"].is_null());
        assert_eq!(updated[2]["payload"]["status"], "success");
        assert_eq!(updated[2]["payload"]["result"], "fn main() {}");
    }

    #[test]
    fn a_running_tool_stays_open_until_the_agent_finishes() {
        let raw = transcript(&[assistant(json!([
            { "type": "tool_use", "id": "u1", "name": "Grep", "input": { "pattern": "x" } },
        ]))]);
        assert!(of(&agent_chat_events("t", "a", &raw, false), "item.completed").is_empty());
        let events = agent_chat_events("t", "a", &raw, true);
        assert_eq!(of(&events, "item.completed").len(), 1);
        assert_eq!(
            of(&events, "item.updated")[0]["payload"]["status"],
            "success"
        );
    }

    #[test]
    fn todo_and_task_tools_keep_one_plan_item() {
        let raw = transcript(&[
            assistant(
                json!([{ "type": "tool_use", "id": "u1", "name": "TaskCreate",
                "input": { "subject": "Read" } }]),
            ),
            results(json!([{ "type": "tool_result", "tool_use_id": "u1",
                "content": "Task #4 created successfully" }])),
            assistant(
                json!([{ "type": "tool_use", "id": "u2", "name": "TaskUpdate",
                "input": { "taskId": "4", "status": "completed" } }]),
            ),
        ]);
        let events = agent_chat_events("t", "a", &raw, true);

        assert_eq!(of(&events, "item.started").len(), 1);
        let updated = of(&events, "item.updated");
        assert_eq!(updated.len(), 1);
        assert_eq!(
            updated[0]["payload"]["steps"],
            json!([{ "step": "Read", "status": "completed" }])
        );
    }

    #[test]
    fn an_attached_image_read_back_is_not_shown_again() {
        let image = json!([{ "type": "image",
            "source": { "type": "base64", "media_type": "image/png", "data": "AA==" } }]);
        for (path, shown) in [
            ("/h/.poracode/attachments/a.png", false),
            ("/r/a.png", true),
        ] {
            let raw = transcript(&[
                assistant(json!([{ "type": "tool_use", "id": "u1", "name": "Read",
                    "input": { "file_path": path } }])),
                results(json!([{ "type": "tool_result", "tool_use_id": "u1", "content": image }])),
            ]);
            let events = agent_chat_events("t", "a", &raw, true);
            let images = &of(&events, "item.updated")[0]["payload"]["images"];
            assert_eq!(images.is_array(), shown, "{path}");
        }
    }
}
