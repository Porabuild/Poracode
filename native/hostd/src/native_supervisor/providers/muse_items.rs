//! Muse transcript items and the todo list, as canonical rows.

use poracode_supervisor::muse_client::{MuseItem, MuseToolCallUpdate, parse_item};

use super::muse_subagents::MuseSubagents;
use super::*;

#[derive(Default)]
pub(super) struct MuseItems {
    plan: Option<String>,
    /// Sub-agent id to its title and type; later calls name only the id.
    subagents: HashMap<String, (Option<String>, Option<String>)>,
    /// Rows that keep running after the turn that started them.
    background: HashMap<String, (String, String)>,
    /// Items whose output has already been streamed.
    streamed: HashSet<String>,
}

impl MuseItems {
    pub(super) fn tool_call(
        &mut self,
        call: &MuseToolCallUpdate,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
        children: Option<&MuseSubagents>,
    ) {
        let name = call.name.as_str();
        let mut status = match call.status {
            MuseToolStatus::Success => "success",
            MuseToolStatus::Error => "error",
            MuseToolStatus::Running => "running",
        };
        let outcome = call
            .result
            .as_deref()
            .and_then(|result| serde_json::from_str::<Value>(result).ok())
            .unwrap_or(Value::Null);
        // A refused delegation reports success with the refusal in its result.
        if status == "success"
            && (name.starts_with("subagent_") || matches!(name, "work_stop" | "workflow"))
            && outcome["status"] == "rejected"
        {
            status = "error";
        }
        let mut payload = json!({"name": name, "kind": tool_kind(name), "status": status});
        if let Some(title) = &call.title {
            payload["title"] = json!(title);
        }
        if let Some(args) = &call.args {
            payload["args"] = args.clone();
        }
        if let Some(result) = &call.result {
            payload["result"] = json!(result);
        }
        let args = call.args.clone().unwrap_or(Value::Null);
        let agent = self.describe_subagent(&mut payload, name, &args, &outcome, status);
        let background = call.raw["background"] == true || name == "monitor";
        let done = call.phase == MuseItemPhase::Completed;
        // A launch is over once the child has started; its row waits for the child.
        let launch = children
            .zip(agent)
            .filter(|_| outcome["status"] != "rejected");
        let held = launch.as_ref().is_some_and(|(children, agent)| {
            children.prepare(agent, outcome["status"] == "accepted", &mut payload)
        });
        let shown = launch.map(|launch| (launch, payload.clone()));
        self.row(
            mapper,
            sink,
            &call.item_id,
            "tool_call",
            payload,
            done && !held,
            background || held,
        );
        if let Some(((children, agent), payload)) = shown {
            // The children's state settles a held row, not the turn or the close.
            if held {
                self.background.remove(&call.item_id);
            }
            children.attach(&agent, &call.item_id, payload, held || !done);
        }
    }

    /// Shows the sub-agent and workflow calls of a resumed transcript again,
    /// so that their rows pick up what their children did since.
    pub(super) fn restore(
        &mut self,
        history: &[Value],
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
        children: &MuseSubagents,
    ) {
        for raw in history {
            let phase = if raw["status"] == "inProgress" {
                MuseItemPhase::Updated
            } else {
                MuseItemPhase::Completed
            };
            let Ok((item, call)) = parse_item(raw, phase) else {
                continue;
            };
            match call {
                Some(call) if is_launch(&call.name) => {
                    self.tool_call(&call, mapper, sink, Some(children));
                }
                Some(_) => {}
                None if matches!(item.kind.as_str(), "subagent" | "workflow") => {
                    self.item(&item, mapper, sink, Some(children));
                    if item.kind == "workflow" {
                        sink.on_runtime_event(json!({
                            "type":"item.updated", "threadId":mapper.thread_id,
                            "itemId":format!("tool-{}", item.item_id),
                            "payload":workflow_payload(raw, row_status(item.status.as_deref())),
                        }));
                    }
                }
                None => {}
            }
        }
        children.republish();
    }

    /// Items other than tool calls and messages.
    pub(super) fn item(
        &mut self,
        item: &MuseItem,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
        children: Option<&MuseSubagents>,
    ) {
        let raw = &item.raw;
        let done = item.phase == MuseItemPhase::Completed;
        let status = row_status(item.status.as_deref());
        match item.kind.as_str() {
            "toolCall" | "agentMessage" | "assistantMessage" | "message" | "reasoning"
            | "userMessage" | "reminder" | "reminderChild" => {}
            "userShell" => self.shell(item, mapper, sink),
            "workflow" => {
                let payload = workflow_payload(raw, status);
                self.row(
                    mapper,
                    sink,
                    &item.item_id,
                    "tool_call",
                    payload,
                    done,
                    true,
                );
                if let Some(children) = children {
                    children.workflow(&item.item_id, raw);
                }
            }
            // The parent's account of a child, not a call of its own.
            "subagent" if children.is_some_and(|children| children.native(raw)) => {}
            "compaction" => {
                let mut payload =
                    json!({"name":"ContextCompaction", "kind":"other", "status":status});
                if let Some(trigger) = text(raw, "trigger") {
                    payload["args"] = json!({"trigger": trigger});
                }
                self.row(
                    mapper,
                    sink,
                    &item.item_id,
                    "tool_call",
                    payload,
                    done,
                    false,
                );
            }
            kind => {
                let title = ["fallbackText", "title", "description"]
                    .iter()
                    .find_map(|key| text(raw, key))
                    .unwrap_or(kind);
                let mut payload = json!({"name":kind, "title":title, "status":status});
                if let Some(result) = ["visibleOutput", "text", "finalSummary", "message", "result"]
                    .iter()
                    .find_map(|key| raw.get(key))
                {
                    payload["result"] = result.clone();
                }
                self.row(
                    mapper,
                    sink,
                    &item.item_id,
                    "dynamic_tool_call",
                    payload,
                    done,
                    false,
                );
            }
        }
    }

    fn shell(
        &mut self,
        item: &MuseItem,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        let raw = &item.raw;
        let exit_code = raw["exitCode"].as_i64();
        let status = match item.status.as_deref() {
            Some("inProgress") => "running",
            Some("completed") if exit_code.is_none_or(|code| code == 0) => "success",
            _ => "error",
        };
        let mut payload = json!({
            "command": text(raw, "commandText").unwrap_or_default(), "status": status,
        });
        for key in ["exitCode", "durationMs"] {
            if raw[key].is_number() {
                payload[key] = raw[key].clone();
            }
        }
        let done = item.phase == MuseItemPhase::Completed;
        // Open the row first so output that was never streamed lands inside it.
        self.row(
            mapper,
            sink,
            &item.item_id,
            "command_execution",
            payload.clone(),
            false,
            false,
        );
        if !self.streamed.contains(&item.item_id)
            && let Some(output) = text(raw, "visibleOutput")
        {
            self.output(&item.item_id, output, mapper, sink);
        }
        if done {
            self.row(
                mapper,
                sink,
                &item.item_id,
                "command_execution",
                payload,
                true,
                false,
            );
        }
    }

    /// Command output for a row that is still open.
    pub(super) fn output(
        &mut self,
        item_id: &str,
        delta: &str,
        mapper: &CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        let Some((row, _)) = mapper
            .open_tools
            .get(item_id)
            .or_else(|| self.background.get(item_id))
        else {
            return;
        };
        sink.on_runtime_event(json!({
            "type":"content.delta", "threadId":mapper.thread_id, "itemId":row,
            "stream":"command_output", "delta":delta,
        }));
        self.streamed.insert(item_id.to_owned());
    }

    #[allow(clippy::too_many_arguments)]
    fn row(
        &mut self,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
        item_id: &str,
        item_type: &str,
        payload: Value,
        done: bool,
        background: bool,
    ) {
        if let Some(open) = self.background.remove(item_id) {
            mapper.open_tools.insert(item_id.to_owned(), open);
        }
        // A resumed session reports the calls its last process left open.
        let row_id = Some(format!("tool-{item_id}"));
        mapper.emit_item(sink, item_id, row_id, item_type, payload, done);
        // Turn end settles what the mapper holds; background rows outlive it.
        if background && let Some(open) = mapper.open_tools.remove(item_id) {
            self.background.insert(item_id.to_owned(), open);
        }
        if done {
            self.streamed.remove(item_id);
        }
    }

    /// Hands the background rows back so that closing the session settles them.
    pub(super) fn release_background(&mut self, mapper: &mut CanonicalTurnMapper) {
        mapper.open_tools.extend(self.background.drain());
    }

    /// Replaces the todo list. One plan row stands for it over the session.
    pub(super) fn todos(
        &mut self,
        todos: &Value,
        mapper: &CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        let items = todos["items"]
            .as_array()
            .or_else(|| todos["todoList"]["items"].as_array());
        let steps: Vec<Value> = items
            .into_iter()
            .flatten()
            .enumerate()
            .map(|(index, item)| {
                let mut step = text(item, "activeForm")
                    .or_else(|| text(item, "text"))
                    .map_or_else(|| format!("Task {}", index + 1), str::to_owned);
                let status = match item["status"].as_str() {
                    // The plan has no cancelled state, so the label says so.
                    Some("cancelled") => {
                        step.push_str(" (cancelled)");
                        "completed"
                    }
                    Some("inProgress" | "in_progress") => "in_progress",
                    Some("completed") => "completed",
                    _ => "pending",
                };
                json!({"step":step, "status":status})
            })
            .collect();
        if steps.is_empty() && self.plan.is_none() {
            return;
        }
        let event = if self.plan.is_some() {
            "item.updated"
        } else {
            "item.started"
        };
        let id = self
            .plan
            .get_or_insert_with(|| format!("plan-{}", Uuid::new_v4()));
        sink.on_runtime_event(json!({
            "type":event, "threadId":mapper.thread_id, "itemId":id, "itemType":"plan",
            "payload":{"steps":steps},
        }));
    }

    /// Returns the child a launch call runs or continues.
    fn describe_subagent(
        &mut self,
        payload: &mut Value,
        name: &str,
        args: &Value,
        outcome: &Value,
        status: &str,
    ) -> Option<String> {
        if !name.starts_with("subagent_") {
            return None;
        }
        let spawning = name == "subagent_spawn";
        if !is_launch(name) {
            payload["isSubAgent"] = json!(false);
            payload["isSubAgentResume"] = json!(false);
            return None;
        }
        // A spawn learns the id from its result; later calls pass it in.
        let agent = subagent_id(args).or_else(|| spawning.then(|| subagent_id(outcome)).flatten());
        let previous = agent.and_then(|agent| self.subagents.get(agent)).cloned();
        let (known_title, known_type) = previous.unwrap_or_default();
        let title = ["task_name", "role", "description"]
            .iter()
            .find_map(|key| trimmed(args, key))
            .map(str::to_owned)
            .or(known_title);
        let kind = ["agent", "agentType", "type"]
            .iter()
            .find_map(|key| trimmed(args, key))
            .map(str::to_owned)
            .or(known_type);
        if spawning
            && let Some(agent) = agent
            && (title.is_some() || kind.is_some())
        {
            self.subagents
                .insert(agent.to_owned(), (title.clone(), kind.clone()));
        }
        payload["isSubAgent"] = json!(true);
        if !spawning {
            payload["isSubAgentResume"] = json!(true);
        }
        if let Some(title) = title.as_deref().or(agent) {
            payload["title"] = json!(title);
        }
        if let Some(kind) = kind {
            payload["subAgentType"] = json!(kind);
        }
        payload["subAgentStatus"] = json!(match status {
            "running" => "running",
            "error" => "failed",
            _ => "completed",
        });
        agent.map(str::to_owned)
    }
}

fn row_status(status: Option<&str>) -> &'static str {
    match status {
        Some("inProgress") => "running",
        Some("completed") => "success",
        _ => "error",
    }
}

/// Whether a tool call runs a child, as opposed to asking about one.
fn is_launch(name: &str) -> bool {
    matches!(name, "subagent_spawn" | "subagent_send_message")
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().filter(|text| !text.is_empty())
}

fn trimmed<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn subagent_id(value: &Value) -> Option<&str> {
    ["subagent_id", "id", "subagentId", "agentId", "subagent"]
        .iter()
        .find_map(|key| trimmed(value, key))
}

fn tool_kind(name: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    let starts = |prefixes: &[&str]| prefixes.iter().any(|prefix| lower.starts_with(prefix));
    if matches!(
        name,
        "subagent_status" | "subagent_wait" | "subagent_read_result"
    ) {
        "read"
    } else if name == "web_search" {
        "search"
    } else if starts(&["read", "ls", "glob", "list"]) {
        "read"
    } else if starts(&["edit", "write", "apply", "patch"]) {
        "edit"
    } else if starts(&["grep", "find", "search"]) {
        "search"
    } else if starts(&["bash", "powershell", "pwsh", "exec", "shell", "command"]) {
        "execute"
    } else if starts(&["fetch", "web", "http"]) {
        "fetch"
    } else {
        "other"
    }
}

/// A workflow as a delegated row.
fn workflow_payload(item: &Value, status: &str) -> Value {
    let title = text(item, "fallbackText")
        .or_else(|| text(item, "entryId"))
        .unwrap_or("workflow");
    let summary = text(item, "finalSummary");
    let mut result = json!({
        "children": item["children"].as_array().cloned().unwrap_or_default(),
    });
    if let Some(summary) = summary {
        result["summary"] =
            serde_json::from_str(summary).unwrap_or_else(|_| Value::String(summary.to_owned()));
    } else if let Some(message) = text(item, "message") {
        result["message"] = json!(message);
    }
    if item["stopAvailable"].is_boolean() {
        result["stopAvailable"] = item["stopAvailable"].clone();
    }
    let mut args = json!({});
    if text(item, "entryId").is_some() {
        args["name"] = item["entryId"].clone();
    }
    if text(item, "scriptId").is_some() {
        args["scriptId"] = item["scriptId"].clone();
    }
    let mut progress = json!({"description": title});
    if item["durationMs"].is_number() {
        progress["durationMs"] = item["durationMs"].clone();
    }
    let agent_status = match status {
        "running" if item["paused"] == true => "paused",
        "running" => "running",
        _ if item["status"] == "cancelled" => "cancelled",
        "success" => "completed",
        _ => "failed",
    };
    json!({
        "name":"workflow", "title":title, "kind":"other", "isSubAgent":true,
        "subAgentStatus":agent_status, "status":status, "args":args, "result":result,
        "progress":progress,
    })
}
