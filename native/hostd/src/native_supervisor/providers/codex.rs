//! Codex app-server sessions.

use super::codex_items::{codex_mcp_progress, codex_reasoning_delta, codex_system_error};
use super::*;
use poracode_supervisor::codex_client::{CodexClientError, server_error_text};

pub(super) fn send_oob_steer_line(
    writer: &ExecdPipeWriter,
    waiters: &OobResponseWaiters,
    steer_id: &str,
    line: &str,
) -> Result<(), String> {
    send_oob_line_within(writer, waiters, steer_id, line, Duration::from_secs(15))
}

fn send_oob_line_within(
    writer: &ExecdPipeWriter,
    waiters: &OobResponseWaiters,
    steer_id: &str,
    line: &str,
    timeout: Duration,
) -> Result<(), String> {
    let (tx, rx) = mpsc::channel();
    lock_unpoisoned(waiters).insert(steer_id.to_owned(), tx);
    if let Err(err) = writer.write_line(line) {
        lock_unpoisoned(waiters).remove(steer_id);
        return Err(err);
    }
    match rx.recv_timeout(timeout) {
        Ok(res) => res.map(|_| ()),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            lock_unpoisoned(waiters).remove(steer_id);
            Err(format!(
                "timed out waiting for steer acknowledgement ({steer_id})"
            ))
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            lock_unpoisoned(waiters).remove(steer_id);
            Err("provider session closed before acknowledging steer".to_owned())
        }
    }
}

pub(super) fn interrupt_codex_turn(
    writer: &ExecdPipeWriter,
    thread_id: &str,
    turn_id: &str,
    sent: &Mutex<Option<String>>,
) -> Result<(), String> {
    let mut sent = lock_unpoisoned(sent);
    if sent.as_deref() == Some(turn_id) {
        return Ok(());
    }
    let id = format!("poracode-interrupt-{turn_id}");
    let line = json!({
        "jsonrpc": "2.0", "id": id, "method": "turn/interrupt",
        "params": { "threadId": thread_id, "turnId": turn_id }
    })
    .to_string();
    writer.write_line(&line)?;
    *sent = Some(turn_id.to_owned());
    Ok(())
}

pub(crate) fn codex_slash_command(prompt: &str) -> Option<(&'static str, Option<&str>)> {
    let prompt = prompt.trim();
    if prompt == "/compact" {
        return Some(("compact", None));
    }
    let args = prompt.strip_prefix("/goal")?;
    if !args.is_empty() && !args.starts_with(char::is_whitespace) {
        return None;
    }
    let args = args.trim();
    let action = if args.is_empty() {
        "view"
    } else if ["clear", "reset", "off", "none"]
        .iter()
        .any(|alias| args.eq_ignore_ascii_case(alias))
    {
        "clear"
    } else if args.eq_ignore_ascii_case("pause") {
        "pause"
    } else if args.eq_ignore_ascii_case("resume") {
        "resume"
    } else {
        return Some(("replace", Some(args)));
    };
    Some((action, None))
}

pub(super) fn codex_goal_request(
    thread_id: &str,
    action: &str,
    objective: Option<&str>,
) -> Result<(&'static str, Value), String> {
    match action {
        "edit" | "replace" => Ok((
            "thread/goal/set",
            json!({
                "threadId": thread_id,
                "objective": objective.filter(|text| !text.trim().is_empty())
                    .ok_or_else(|| "objective is required for edit action".to_owned())?,
                "status": "active"
            }),
        )),
        "pause" | "resume" => Ok((
            "thread/goal/set",
            json!({"threadId": thread_id, "status": if action == "pause" { "paused" } else { "active" }}),
        )),
        "clear" => Ok(("thread/goal/clear", json!({"threadId": thread_id}))),
        "compact" => Ok(("thread/compact/start", json!({"threadId": thread_id}))),
        _ => Err(format!("Unknown goal control action: {action}")),
    }
}

pub(super) fn codex_context_tokens(raw: &str) -> Option<u32> {
    super::super::context_windows::parse_tokens(raw)
}

pub(super) struct CodexPromptSettings {
    pub(super) turn: Value,
    /// `None` leaves the window to the app-server.
    pub(super) window: Option<u32>,
    pub(super) sandbox: Option<String>,
}

impl CodexPromptSettings {
    pub(super) fn new(config: &Value) -> Self {
        Self {
            turn: codex_turn_settings(config),
            window: Some(
                config["contextSize"]
                    .as_str()
                    .and_then(codex_context_tokens)
                    .unwrap_or(400_000),
            ),
            sandbox: config["sandboxMode"].as_str().map(str::to_owned),
        }
    }

    pub(super) fn pin_local(&mut self, profile: &Value) {
        let Some(model) = profile["model"].as_str() else {
            return;
        };
        // A local model's window is unknown unless its profile states it.
        self.window = profile["contextLength"]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok());
        self.turn["model"] = json!(model);
        self.turn["serviceTier"] = Value::Null;
        if let Some(fields) = self.turn.as_object_mut() {
            fields.remove("effort");
        }
        if let Some(settings) = self.turn.pointer_mut("/collaborationMode/settings") {
            settings["model"] = json!(model);
            settings["reasoning_effort"] = json!("medium");
        }
    }

    pub(super) fn resume_params(&self, thread_id: &str, cwd: &str) -> CodexThreadResumeParams {
        let mut overrides = json!({"model_reasoning_summary": "auto"});
        if let Some(window) = self.window {
            overrides["model_context_window"] = json!(window);
            overrides["model_auto_compact_token_limit"] = json!(u64::from(window) * 95 / 100);
        }
        if let Some(effort) = self.turn.get("effort") {
            overrides["model_reasoning_effort"] = effort.clone();
        }
        let string = |key: &str| self.turn[key].as_str().map(str::to_owned);
        CodexThreadResumeParams {
            model: string("model"),
            approval_policy: string("approvalPolicy"),
            approvals_reviewer: string("approvalsReviewer"),
            sandbox: self.sandbox.clone(),
            config: Some(overrides),
            ..CodexThreadResumeParams::new(thread_id).with_cwd(cwd)
        }
    }
}

pub(super) fn codex_segment_inputs(prompt: &str, segments: Option<&Value>) -> Vec<CodexInput> {
    let Some(segments) = segments.and_then(Value::as_array) else {
        return vec![CodexInput::text(prompt)];
    };
    let mut inputs = Vec::new();
    let has_skill = segments.iter().any(|segment| {
        segment["kind"] == "skill" && segment.get("path").and_then(Value::as_str).is_some()
    });
    for segment in segments {
        let kind = segment["kind"].as_str().unwrap_or_default();
        let path = segment["path"].as_str().filter(|path| !path.is_empty());
        match (kind, path) {
            ("attachment", Some(path))
                if [
                    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif",
                ]
                .iter()
                .any(|extension| path.to_ascii_lowercase().ends_with(extension)) =>
            {
                inputs.push(CodexInput::Raw(json!({"type":"localImage","path":path})));
            }
            ("file" | "attachment", Some(path)) => {
                let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
                inputs.push(CodexInput::Raw(
                    json!({"type":"mention","path":path,"name":name}),
                ));
            }
            ("skill", Some(path)) => {
                if let Some(name) = segment["name"].as_str() {
                    inputs.push(CodexInput::Raw(
                        json!({"type":"skill","name":name,"path":path}),
                    ));
                }
            }
            _ => {}
        }
    }
    let text = if has_skill {
        let mut text = String::new();
        for segment in segments {
            match segment["kind"].as_str() {
                Some("text") => text.push_str(segment["content"].as_str().unwrap_or_default()),
                Some("mcp") => {
                    text.push('@');
                    text.push_str(segment["name"].as_str().unwrap_or_default());
                }
                Some("skill") if segment["path"].as_str().is_none() => {
                    text.push_str(segment["invocation"].as_str().unwrap_or_default());
                }
                Some("diff_comment") => {
                    let path = segment["path"].as_str().unwrap_or_default();
                    let side = if segment["side"] == "old" { "-" } else { "+" };
                    let line = &segment["lineNumber"];
                    let state = if segment["staged"] == true {
                        "staged"
                    } else {
                        "unstaged"
                    };
                    let body = segment["body"].as_str().unwrap_or_default().trim();
                    text.push_str(&format!(
                        "Review comment on {path}:{side}{line} ({state}):\n{body}"
                    ));
                }
                _ => {}
            }
        }
        text.trim().to_owned()
    } else {
        prompt.to_owned()
    };
    if !text.is_empty() {
        inputs.push(CodexInput::text(text));
    }
    inputs
}

pub(super) fn codex_turn_settings(config: &Value) -> Value {
    let get = |key: &str| {
        config
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
    };
    let mut settings = json!({"summary":"auto","serviceTier": if config.get("fast").and_then(Value::as_bool) == Some(true) { json!("fast") } else { Value::Null }});
    let effort = get("effort").or_else(|| get("reasoningEffort"));
    if let Some(value) = effort {
        settings["effort"] = json!(value);
    }
    if let Some(model) = get("model") {
        let plan = get("mode") == Some("plan");
        let instructions = if plan {
            "You are operating in plan mode. Produce a clear, step-by-step plan for the user's request. Do not edit files, run shell commands, or call mutating tools — gather context with read-only tools as needed, then present the plan and wait for the user to approve before executing any changes."
        } else {
            "You are operating in default mode. Any prior plan-mode instructions no longer apply: you may edit files, run commands, and use mutating tools as appropriate to fulfill the user's request."
        };
        settings["model"] = json!(model);
        settings["collaborationMode"] = json!({
            "mode": if plan { "plan" } else { "default" },
            "settings":{"model":model,"reasoning_effort":effort.unwrap_or("medium"),"developer_instructions":instructions}
        });
    }
    if let Some(policy) = get("approvalPolicy") {
        settings["approvalPolicy"] = json!(policy);
    }
    if get("approvalPolicy") == Some("never") {
        settings["approvalsReviewer"] = json!("user");
    } else if let Some(reviewer) = get("approvalsReviewer") {
        settings["approvalsReviewer"] = json!(reviewer);
    }
    let sandbox = match get("sandboxMode") {
        Some("read-only") => Some("readOnly"),
        Some("workspace-write") => Some("workspaceWrite"),
        Some("danger-full-access") => Some("dangerFullAccess"),
        _ => None,
    };
    if let Some(sandbox) = sandbox {
        settings["sandboxPolicy"] = json!({"type": sandbox});
    }
    settings
}

#[derive(Default)]
pub(super) struct PendingCodexTurn {
    pub(super) cancelled: bool,
    pub(super) remote_id: Option<String>,
}

// ---------------------------------------------------------------------------
// CodexJsonRpc lane
// ---------------------------------------------------------------------------

pub(super) fn codex_item_payload(kind: &str, source: &Value, completed: bool) -> Value {
    let status = if !source["failure"].is_null()
        || matches!(
            source["status"].as_str(),
            Some("failed" | "declined" | "error" | "interrupted" | "incomplete")
        ) {
        "error"
    } else if completed {
        "success"
    } else {
        "running"
    };
    match kind {
        "assistant_message" => codex_message_payload(source, completed),
        "dynamic_tool_call" | "image_view" | "tool_call" => {
            codex_tool_payload(source, status, completed)
        }
        "mcp_tool_call" => {
            let server = source["server"]
                .as_str()
                .or_else(|| source["serverId"].as_str());
            let tool = source["tool"].as_str();
            let (server, tool) = match (server, tool) {
                (Some("codex_apps"), Some(tool)) => tool
                    .split_once('.')
                    .map_or((server, Some(tool)), |(app, name)| (Some(app), Some(name))),
                _ => (server, tool),
            };
            let name = match (server, tool) {
                (Some(server), Some(tool)) => format!("mcp__{server}__{tool}"),
                (_, Some(tool)) => tool.to_owned(),
                _ => "tool".to_owned(),
            };
            let mut payload = json!({"name":name, "status":status});
            if let Some(server) = server {
                payload["serverId"] = json!(server);
            }
            if let Some(args) = source
                .get("args")
                .or_else(|| source.get("input"))
                .or_else(|| source.get("arguments"))
            {
                payload["args"] = args.clone();
            }
            if completed {
                if let Some(result) = source
                    .get("result")
                    .filter(|v| !v.is_null())
                    .or_else(|| source.get("output"))
                {
                    payload["result"] = result.clone();
                } else if let Some(message) = source["error"]["message"].as_str() {
                    payload["result"] =
                        json!({"content":[{"type":"text","text":message}],"isError":true});
                }
            }
            payload
        }
        "web_search" => {
            let action = &source["action"];
            let query = action["queries"]
                .as_array()
                .filter(|v| !v.is_empty())
                .map(|queries| {
                    queries
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(" · ")
                })
                .or_else(|| match action["type"].as_str() {
                    Some("search") => action["query"].as_str().map(str::to_owned),
                    Some("openPage" | "open_page") => action["url"].as_str().map(str::to_owned),
                    Some("findInPage" | "find_in_page") => {
                        match (action["pattern"].as_str(), action["url"].as_str()) {
                            (Some(pattern), Some(url)) => Some(format!("{pattern} in {url}")),
                            (Some(value), None) | (None, Some(value)) => Some(value.to_owned()),
                            _ => None,
                        }
                    }
                    _ => None,
                })
                .or_else(|| source["query"].as_str().map(str::to_owned));
            let mut payload = json!({"status":status});
            if let Some(query) = query {
                payload["query"] = json!(query);
            }
            if action.is_object() {
                payload["args"] = action.clone();
                for key in ["action", "queries", "url", "pattern"] {
                    let value = if key == "action" {
                        action.get("type").or_else(|| action.get("action"))
                    } else {
                        action.get(key)
                    };
                    if let Some(value) = value.filter(|v| !v.is_null()) {
                        payload[key] = if key == "action" && value == "openPage" {
                            json!("open_page")
                        } else if key == "action" && value == "findInPage" {
                            json!("find_in_page")
                        } else {
                            value.clone()
                        };
                    }
                }
            }
            if completed {
                if let Some(entries) = source["results"]
                    .as_array()
                    .or_else(|| source["content"].as_array())
                {
                    payload["resultCount"] = json!(entries.len());
                }
                if let Some(contents) = codex_web_results(&source["results"]) {
                    payload["result"] = json!({"contents": contents});
                } else if let Some(result) = source.get("result").or_else(|| source.get("output")) {
                    payload["result"] = result.clone();
                }
            }
            payload
        }
        "reasoning" if !completed => json!({}),
        "command_execution" => {
            let mut payload =
                json!({"command":source["command"].as_str().unwrap_or_default(), "status":status});
            for key in ["cwd", "exitCode", "durationMs"] {
                if !source[key].is_null() {
                    payload[key] = source[key].clone();
                }
            }
            if let Some(actions) = source["commandActions"].as_array() {
                let mut mapped = Vec::new();
                for action in actions {
                    let kind = match action["type"].as_str() {
                        Some("read") if action["path"].is_string() => "read",
                        Some("listFiles") => "list",
                        Some("search") => "search",
                        _ => {
                            mapped.clear();
                            break;
                        }
                    };
                    let mut entry = json!({"kind":kind});
                    for key in ["path", "name", "query"] {
                        if let Some(value) = action.get(key).filter(|v| v.is_string()) {
                            entry[key] = value.clone();
                        }
                    }
                    mapped.push(entry);
                }
                if !mapped.is_empty() {
                    payload["actions"] = json!(mapped);
                }
            }
            payload
        }
        "file_change" => {
            let changes = source["changes"].as_array();
            let path = source["path"].as_str().or_else(|| {
                changes.and_then(|c| {
                    c.iter().find_map(|v| {
                        v["kind"]["move_path"]
                            .as_str()
                            .or_else(|| v["path"].as_str())
                    })
                })
            });
            let mut kinds = changes
                .into_iter()
                .flatten()
                .filter_map(|v| v["kind"].as_str().or_else(|| v["kind"]["type"].as_str()))
                .map(|kind| match kind {
                    "add" | "create" => "create",
                    "delete" => "delete",
                    _ => "edit",
                });
            let first = kinds.next().unwrap_or("edit");
            let kind = if kinds.any(|kind| kind != first) {
                "edit"
            } else {
                first
            };
            let mut payload =
                json!({"path":path.unwrap_or_default(), "changeKind":kind, "status":status});
            if let Some(changes) = changes {
                if let Some(summary) = codex_diff_summary(changes) {
                    payload["diffSummary"] = summary;
                }
                // The diff view reads the changes from an object.
                payload[if completed { "result" } else { "args" }] = json!({"changes": changes});
            }
            payload
        }
        _ => Value::Null,
    }
}

/// The title and address of each web search hit, for the expanded row.
fn codex_web_results(results: &Value) -> Option<Vec<Value>> {
    let contents: Vec<Value> = results
        .as_array()?
        .iter()
        .filter_map(|entry| {
            let text = ["title", "url"]
                .iter()
                .filter_map(|key| entry[*key].as_str().filter(|text| !text.trim().is_empty()))
                .collect::<Vec<_>>()
                .join("\n");
            (!text.is_empty()).then(|| json!({"type":"text", "text":text}))
        })
        .take(50)
        .collect();
    (!contents.is_empty()).then_some(contents)
}

/// Dynamic tool calls and image items, which share the plain tool row.
fn codex_tool_payload(source: &Value, status: &str, completed: bool) -> Value {
    let text = |key: &str| source[key].as_str().filter(|value| !value.is_empty());
    let name = ["title", "name", "tool", "type"]
        .iter()
        .find_map(|key| text(key));
    let mut payload = json!({"name":name.unwrap_or("tool"), "status":status});
    let kept = |keys: &[&str]| -> serde_json::Map<String, Value> {
        keys.iter()
            .filter_map(|&key| Some((key.to_owned(), json!(text(key)?))))
            .collect()
    };
    let generation = source["type"] == "imageGeneration";
    let args = if source["type"] == "imageView" && text("path").is_some() {
        Some(Value::Object(kept(&["path"])))
    } else {
        let mut inputs = if generation {
            kept(&["savedPath", "fileId", "generationId"])
        } else {
            serde_json::Map::new()
        };
        if let Some(path) = inputs.get("savedPath").cloned() {
            inputs.insert("path".into(), path);
        }
        if generation && let Some(prompt) = text("revisedPrompt") {
            inputs.insert("prompt".into(), json!(prompt));
        }
        if inputs.is_empty() {
            ["args", "input", "arguments"]
                .iter()
                .find_map(|key| source.get(*key))
                .cloned()
        } else {
            Some(Value::Object(inputs))
        }
    };
    // A finished row repeats only a generation's inputs, which arrive late.
    if let Some(args) = args.filter(|_| !completed || generation) {
        payload["args"] = args;
    }
    if completed {
        let result = ["result", "output"]
            .iter()
            .find_map(|key| source.get(*key))
            .cloned()
            .or_else(|| {
                let mut metadata = kept(&["fileId", "savedPath", "revisedPrompt", "generationId"]);
                if source["failure"].is_object() {
                    metadata.insert("failure".into(), source["failure"].clone());
                }
                (generation && !metadata.is_empty()).then(|| Value::Object(metadata))
            });
        if let Some(result) = result {
            payload["result"] = result;
        }
    }
    payload
}

/// A message's text arrives as deltas, so its payload carries only what they
/// cannot: a reply form, and the text to show for it.
fn codex_message_payload(source: &Value, completed: bool) -> Value {
    let Some((form, fallback)) = codex_reply_form(source) else {
        return json!({"content": []});
    };
    let text = codex_message_text(source).filter(|text| !text.is_empty());
    let content = match text {
        Some(_) if !completed => json!([]),
        _ => json!([{"kind":"text", "text":text.unwrap_or(&fallback)}]),
    };
    json!({"content":content, "replyForm":form})
}

/// The text of a message item; review output arrives in its own field.
fn codex_message_text(source: &Value) -> Option<&str> {
    source["text"]
        .as_str()
        .or_else(|| source["review"].as_str())
}

/// The row an item is shown as, for the items with a typed row.
fn codex_item_kind(item: &Value) -> Option<&'static str> {
    Some(match item["type"].as_str()? {
        "agentMessage" | "exitedReviewMode" => "assistant_message",
        "commandExecution" => "command_execution",
        "fileChange" => "file_change",
        "mcpToolCall" => "mcp_tool_call",
        "webSearch" => "web_search",
        "reasoning" => "reasoning",
        "dynamicToolCall" => "dynamic_tool_call",
        "functionCallOutput" => "tool_call",
        "imageView" | "imageGeneration" => "image_view",
        _ => return None,
    })
}

pub(super) fn codex_typed_item(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    provider_id: &str,
    kind: &'static str,
    source: &Value,
) -> String {
    if let Some((id, _, _)) = mapper.codex_typed_items.get(provider_id) {
        return id.clone();
    }
    if let Some(row) = mapper.codex_items.stopped_row(provider_id) {
        return row.clone();
    }
    let id = format!("codex-item-{}", Uuid::new_v4());
    sink.on_runtime_event(json!({
        "type":"item.started", "threadId":mapper.thread_id, "itemId":id,
        "itemType":kind, "payload":codex_item_payload(kind, source, false),
    }));
    mapper
        .codex_typed_items
        .insert(provider_id.to_owned(), (id.clone(), kind, false));
    id
}

pub(super) fn codex_typed_delta(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    provider_id: &str,
    kind: &'static str,
    stream: &str,
    delta: &str,
) {
    // Late output must not reopen a command that a failed turn closed.
    if delta.is_empty() || mapper.codex_items.stopped_row(provider_id).is_some() {
        return;
    }
    let id = codex_typed_item(mapper, sink, provider_id, kind, &Value::Null);
    if let Some((_, _, seen)) = mapper.codex_typed_items.get_mut(provider_id) {
        *seen = true;
    }
    sink.on_runtime_event(json!({
        "type":"content.delta", "threadId":mapper.thread_id, "itemId":id,
        "stream":stream, "delta":delta,
    }));
}

pub(super) fn codex_typed_complete(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    provider_id: &str,
    kind: &'static str,
    source: &Value,
) {
    if let Some(row) = mapper.codex_items.finish(provider_id) {
        finish_stopped_command(&mapper.thread_id, sink, &row, source);
        return;
    }
    codex_typed_item(mapper, sink, provider_id, kind, source);
    if let Some((id, _, seen)) = mapper.codex_typed_items.remove(provider_id) {
        let fallback = match kind {
            "assistant_message" => codex_message_text(source).map(|text| ("assistant_text", text)),
            "command_execution" => {
                codex_command_output(source).map(|text| ("command_output", text))
            }
            _ => None,
        };
        if !seen
            && let Some((stream, delta)) = fallback
            && !delta.is_empty()
        {
            sink.on_runtime_event(json!({"type":"content.delta", "threadId":mapper.thread_id,
                "itemId":id, "stream":stream, "delta":delta}));
        }
        let mut payload = if kind == "reasoning"
            || kind == "assistant_message" && codex_reply_form(source).is_none()
        {
            Value::Null
        } else {
            codex_item_payload(kind, source, true)
        };
        if let Some(image) = codex_image_preview(source, mapper.codex_items.wsl_distro.as_deref()) {
            payload["images"] = json!([image]);
        }
        let mut event = json!({"type":"item.completed", "threadId":mapper.thread_id, "itemId":id});
        if !payload.is_null() {
            event["payload"] = payload;
        }
        sink.on_runtime_event(event);
    }
}

pub(super) fn map_codex_notification(
    notif: &CodexNotification,
    target_codex_thread_id: &str,
    host_turn_id: &str,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) {
    match notif {
        CodexNotification::AgentMessageDelta {
            thread_id,
            item_id,
            delta,
            ..
        } => {
            if thread_id == target_codex_thread_id {
                codex_typed_delta(
                    mapper,
                    sink,
                    item_id,
                    "assistant_message",
                    "assistant_text",
                    delta,
                );
            }
        }
        CodexNotification::ItemStarted {
            thread_id,
            turn_id,
            item,
        } => {
            if thread_id != target_codex_thread_id {
                return;
            }
            if item.raw["type"] == "commandExecution" {
                mapper.codex_items.track_command(turn_id, &item.id);
            }
            if item.raw["type"] == "contextCompaction" {
                codex_compaction(mapper, sink, &item.id, false);
                return;
            }
            // Input steered into the running turn answers what was asked.
            if item.raw["type"] == "userMessage" {
                answer_reply_form(mapper, sink);
            }
            if codex_reply_form(&item.raw).is_some() {
                note_reply_form(mapper, sink);
            }
            if let Some(kind) = codex_item_kind(&item.raw) {
                let already_started = mapper.codex_typed_items.contains_key(&item.id);
                codex_typed_item(mapper, sink, &item.id, kind, &item.raw);
                if kind == "assistant_message"
                    && !already_started
                    && let Some(text) = codex_message_text(&item.raw)
                {
                    codex_typed_delta(mapper, sink, &item.id, kind, "assistant_text", text);
                }
                return;
            }
            match &item.kind {
                poracode_supervisor::codex_client::CodexItemKind::ToolCall { tool, status } => {
                    let norm_status = match status.as_deref() {
                        Some("completed") => "success",
                        Some("failed" | "declined" | "error") => "error",
                        _ => "running",
                    };
                    mapper.emit_tool_call(
                        sink,
                        &item.id,
                        tool,
                        norm_status,
                        item.raw.get("input").cloned(),
                        None,
                    );
                }
                poracode_supervisor::codex_client::CodexItemKind::AgentMessage { text }
                    if !text.is_empty() =>
                {
                    mapper.emit_text_delta(sink, text);
                }
                _ => {}
            }
        }
        CodexNotification::ItemCompleted {
            thread_id, item, ..
        } => {
            if thread_id != target_codex_thread_id {
                return;
            }
            if item.raw["type"] == "contextCompaction" {
                codex_compaction(mapper, sink, &item.id, true);
                return;
            }
            // Questions can first appear on the finished message.
            if codex_reply_form(&item.raw).is_some()
                && mapper.codex_typed_items.contains_key(&item.id)
            {
                note_reply_form(mapper, sink);
            }
            if let Some(kind) = codex_item_kind(&item.raw) {
                codex_typed_complete(mapper, sink, &item.id, kind, &item.raw);
                return;
            }
            if let poracode_supervisor::codex_client::CodexItemKind::ToolCall { tool, status } =
                &item.kind
            {
                let norm_status = match status.as_deref() {
                    Some("failed" | "declined" | "error") => "error",
                    _ => "success",
                };
                mapper.emit_tool_call(
                    sink,
                    &item.id,
                    tool,
                    norm_status,
                    None,
                    item.raw.get("output").cloned(),
                );
            }
        }
        CodexNotification::Error {
            thread_id,
            message,
            error,
            will_retry,
            ..
        } => {
            if thread_id == target_codex_thread_id {
                if *will_retry {
                    sink.on_runtime_event(
                        json!({"type":"warning", "threadId":mapper.thread_id, "message":message}),
                    );
                } else {
                    emit_codex_error(mapper, sink, message, error);
                }
            }
        }
        CodexNotification::Other { method, params } => {
            if params
                .get("threadId")
                .and_then(Value::as_str)
                .is_some_and(|tid| tid != target_codex_thread_id)
            {
                return;
            }
            if let Some(usage) = &mut mapper.codex_usage {
                if method == "model/rerouted" {
                    usage.clear_model();
                } else if method == "thread/settings/updated" {
                    usage.update_model(params);
                    return;
                } else if method == "thread/tokenUsage/updated" {
                    for event in usage.events(&mapper.thread_id, params) {
                        sink.on_runtime_event(event);
                    }
                    return;
                }
            }
            if codex_advisory(mapper, sink, method, params) {
                return;
            }
            if matches!(
                method.as_str(),
                "item/commandExecution/outputDelta" | "item/fileChange/outputDelta"
            ) && let (Some(id), Some(delta)) =
                (params["itemId"].as_str(), params["delta"].as_str())
            {
                let (kind, stream) = if method == "item/commandExecution/outputDelta" {
                    ("command_execution", "command_output")
                } else {
                    ("file_change", "file_change_output")
                };
                codex_typed_delta(mapper, sink, id, kind, stream, delta);
                return;
            }
            if method == "turn/plan/updated" {
                let Some(plan) = params["plan"].as_array() else {
                    return;
                };
                let steps = plan
                    .iter()
                    .filter_map(|entry| {
                        let step = entry["step"].as_str().filter(|s| !s.is_empty())?;
                        let status = match entry["status"].as_str() {
                            Some("inProgress" | "in_progress") => "in_progress",
                            Some("completed") => "completed",
                            _ => "pending",
                        };
                        Some(json!({"step":step,"status":status}))
                    })
                    .collect::<Vec<_>>();
                if steps.is_empty() {
                    return;
                }
                if let Some(id) = &mapper.codex_step_item_id {
                    sink.on_runtime_event(
                        json!({"type":"item.updated","threadId":mapper.thread_id,
                        "itemId":id,"payload":{"steps":steps}}),
                    );
                } else {
                    let id = format!("plan-{}", Uuid::new_v4());
                    sink.on_runtime_event(
                        json!({"type":"item.started","threadId":mapper.thread_id,
                        "itemId":id,"itemType":"plan","payload":{"steps":steps}}),
                    );
                    mapper.codex_step_item_id = Some(id);
                }
                return;
            }
            if matches!(
                method.as_str(),
                "thread/goal/updated" | "thread/goal/cleared"
            ) {
                let goal = &params["goal"];
                let outer_id = params.get("threadId").and_then(Value::as_str);
                let goal_id = goal.get("threadId").and_then(Value::as_str);
                if goal_id.is_some_and(|id| id != target_codex_thread_id)
                    || (outer_id.is_none() && goal_id.is_none())
                {
                    return;
                }
                mapper.goal_seen = true;
                let (item_id, started, payload) = if method == "thread/goal/cleared" {
                    let existing = mapper.goal.take();
                    let item_id = existing
                        .as_ref()
                        .map(|g| g.item_id.clone())
                        .unwrap_or_else(|| format!("goal-{}", Uuid::new_v4()));
                    let mut payload = json!({"action": "cleared"});
                    if let Some(id) = outer_id {
                        payload["providerThreadId"] = json!(id);
                    }
                    (item_id, existing.is_none(), payload)
                } else {
                    if !goal.is_object() {
                        return;
                    }
                    let objective = goal
                        .get("objective")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    if objective.is_some_and(|s| s.chars().count() > 4000) {
                        return;
                    }
                    let created_at = goal.get("createdAt").and_then(Value::as_f64);
                    let is_new =
                        mapper
                            .goal
                            .as_ref()
                            .is_none_or(|old| match (created_at, old.created_at) {
                                (Some(new), Some(old)) => new != old,
                                _ => objective
                                    .zip(old.objective.as_deref())
                                    .is_some_and(|(new, old)| new != old),
                            });
                    if is_new {
                        mapper.goal = Some(CodexGoalIdentity {
                            item_id: format!("goal-{}", Uuid::new_v4()),
                            created_at,
                            objective: objective.map(str::to_owned),
                        });
                    } else if let Some(old) = &mut mapper.goal {
                        if created_at.is_some() {
                            old.created_at = created_at;
                        }
                        if let Some(objective) = objective {
                            old.objective = Some(objective.to_owned());
                        }
                    }
                    let Some(identity) = &mapper.goal else { return };
                    let status = goal.get("status").and_then(Value::as_str);
                    let mut payload = json!({"action": if is_new && status == Some("active") { "set" } else { "updated" }});
                    if let Some(objective) = objective {
                        payload["objective"] = json!(objective);
                    }
                    let metadata = match status {
                        Some("active") => Some(("active", json!(["edit", "pause", "clear"]))),
                        Some("paused" | "blocked") => {
                            Some(("paused", json!(["edit", "resume", "clear"])))
                        }
                        Some("usageLimited") => {
                            Some(("budget_limited", json!(["edit", "resume", "clear"])))
                        }
                        Some("budgetLimited") => Some(("budget_limited", json!(["edit", "clear"]))),
                        Some("complete") => Some(("complete", json!(["edit", "clear"]))),
                        _ => None,
                    };
                    if let Some((status, actions)) = metadata {
                        payload["status"] = json!(status);
                        payload["availableActions"] = actions;
                    }
                    if let Some(id) = goal_id {
                        payload["providerThreadId"] = json!(id);
                    }
                    if let Some(budget) = goal
                        .get("tokenBudget")
                        .filter(|v| v.is_number() || v.is_null())
                    {
                        payload["tokenBudget"] = budget.clone();
                    }
                    for key in ["tokensUsed", "timeUsedSeconds", "updatedAt"] {
                        if let Some(value) = goal.get(key).filter(|v| v.is_number()) {
                            payload[key] = value.clone();
                        }
                    }
                    if status == Some("active") && payload.get("updatedAt").is_none() {
                        let now = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map_or(0.0, |time| time.as_secs_f64());
                        payload["updatedAt"] = json!(now);
                        if is_new && payload.get("timeUsedSeconds").is_none() {
                            payload["timeUsedSeconds"] = json!(0);
                        }
                    } else if status == Some("active")
                        && is_new
                        && payload.get("timeUsedSeconds").is_none()
                    {
                        payload["timeUsedSeconds"] = json!(0);
                    }
                    (identity.item_id.clone(), is_new, payload)
                };
                if started {
                    sink.on_runtime_event(
                        json!({"type":"item.started", "threadId":mapper.thread_id,
                        "itemId":item_id, "itemType":"goal", "payload":payload}),
                    );
                } else {
                    sink.on_runtime_event(
                        json!({"type":"item.updated", "threadId":mapper.thread_id,
                        "itemId":item_id, "payload":payload}),
                    );
                }
                sink.on_runtime_event(
                    json!({"type":"item.completed", "threadId":mapper.thread_id, "itemId":item_id}),
                );
            } else if matches!(
                method.as_str(),
                "item/reasoning/textDelta" | "item/reasoning/summaryTextDelta"
            ) {
                codex_reasoning_delta(mapper, sink, method, params);
            } else if method == "item/mcpToolCall/progress" {
                codex_mcp_progress(mapper, sink, params);
            } else if method == "item/plan/delta"
                && let Some(delta) = params.get("delta").and_then(Value::as_str)
            {
                mapper.emit_plan_delta(sink, delta);
            }
        }
        CodexNotification::ThreadStarted { .. }
        | CodexNotification::TurnStarted { .. }
        | CodexNotification::TurnCompleted { .. } => {
            let _ = host_turn_id;
        }
    }
}

/// The new status, when the notification changes that of `thread`.
fn codex_thread_status<'a>(notif: &'a CodexNotification, thread: &str) -> Option<&'a Value> {
    let CodexNotification::Other { method, params } = notif else {
        return None;
    };
    (method == "thread/status/changed" && params["threadId"] == thread).then(|| &params["status"])
}

/// Why a turn failed, shown before the turn ends.
pub(super) fn emit_codex_turn_error(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    turn: &poracode_supervisor::codex_client::CodexTurn,
) {
    if turn.status == "failed"
        && let Some(message) = &turn.error
    {
        emit_codex_error(mapper, sink, message, &turn.raw["error"]);
    }
}

fn emit_codex_error(
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
    message: &str,
    error: &Value,
) {
    if !mapper.codex_items.errors_shown.insert(message.to_owned()) {
        return;
    }
    if is_codex_auth_error(&error["codexErrorInfo"]) {
        mapper.emit_auth_error(sink, message);
    } else {
        mapper.emit_error(sink, message);
    }
}

/// Read from the structured error, never from its text.
fn is_codex_auth_error(info: &Value) -> bool {
    info == "unauthorized"
        || [
            "httpConnectionFailed",
            "responseStreamConnectionFailed",
            "responseStreamDisconnected",
            "responseTooManyFailedAttempts",
        ]
        .iter()
        .any(|kind| info[*kind]["httpStatusCode"] == 401)
}

/// What a Codex launch may take into a distribution: a profile home native to
/// it, locale settings, the main checkout's folder, and blanks that keep a profile off the account's own
/// credentials. Host credentials never cross.
pub(crate) fn codex_wsl_env(
    env: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, String> {
    let mut carried = BTreeMap::new();
    if let Some(home) = env.get("CODEX_HOME") {
        let mounted_drive = home
            .strip_prefix("/mnt/")
            .and_then(|rest| rest.split('/').next())
            .is_some_and(|part| part.len() == 1 && part.as_bytes()[0].is_ascii_alphabetic());
        if !home.starts_with('/')
            || home == "/"
            || home
                .chars()
                .any(|ch| ch.is_control() || matches!(ch, '\\' | ':'))
            || home
                .split('/')
                .skip(1)
                .any(|part| matches!(part, "" | "." | ".."))
            || mounted_drive
        {
            return Err(
                "Codex profile home must be an absolute distro-native Linux path".to_owned(),
            );
        }
        carried.insert("CODEX_HOME".to_owned(), home.clone());
        for key in ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"] {
            carried.insert(key.to_owned(), String::new());
        }
        if env.contains_key("CODEX_OAUTH_TOKEN") {
            carried.insert("CODEX_OAUTH_TOKEN".to_owned(), String::new());
        }
    }
    for key in ["LANG", "LC_ALL", "TERM"] {
        if let Some(value) = env.get(key) {
            if value.len() > 128
                || !value
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | '@'))
            {
                return Err("Invalid WSL locale or terminal setting".to_owned());
            }
            carried.insert(key.to_owned(), value.clone());
        }
    }
    let project = crate::native_supervisor::terminal::project_root::PROJECT_ROOT;
    if let Some(root) = env.get(project) {
        carried.insert(project.to_owned(), root.clone());
    }
    Ok(carried)
}

pub(super) fn is_missing_codex_thread(
    error: &poracode_supervisor::codex_client::CodexClientError,
    thread_id: &str,
) -> bool {
    use poracode_supervisor::codex_client::CodexClientError;

    let CodexClientError::Rpc { code, message, .. } = error else {
        return false;
    };
    if !matches!(*code, -32000 | -32600 | -32602) || thread_id.trim().is_empty() {
        return false;
    }
    let message = message.trim().to_ascii_lowercase();
    let id = thread_id.to_ascii_lowercase();
    [
        "thread not found".to_owned(),
        format!("thread not found: {id}"),
        format!("thread {id} not found"),
        format!("thread {id} does not exist"),
        format!("unknown thread: {id}"),
        format!("missing thread: {id}"),
        format!("no rollout found for thread id {id}"),
    ]
    .contains(&message)
}

pub(super) fn restricted_codex_overrides(response: &Value) -> Result<Value, String> {
    let invalid = || "Cannot verify restricted Codex MCP configuration.".to_owned();
    let config = response
        .get("config")
        .and_then(Value::as_object)
        .ok_or_else(invalid)?;
    let servers = config
        .get("mcp_servers")
        .or_else(|| config.get("mcpServers"))
        .and_then(Value::as_object)
        .ok_or_else(invalid)?;
    let mut overrides = serde_json::Map::new();
    for (name, server) in servers {
        if !server.is_object()
            || name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            return Err(invalid());
        }
        overrides.insert(format!("mcp_servers.{name}"), json!({"enabled": false}));
    }
    if let Some(plugins) = config.get("plugins").filter(|value| !value.is_null()) {
        for (name, plugin) in plugins.as_object().ok_or_else(invalid)? {
            if !plugin.is_object()
                || name.is_empty()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'@'))
            {
                return Err(invalid());
            }
            overrides.insert(format!("plugins.{name}"), json!({"enabled": false}));
        }
    }
    overrides.insert("features.apps".into(), json!(false));
    overrides.insert("features.plugins".into(), json!(false));
    Ok(Value::Object(overrides))
}

/// Says what to do about a session another Codex client is writing.
pub(super) fn codex_open_error(message: String) -> String {
    if !message
        .to_ascii_lowercase()
        .contains("already has an active writer")
    {
        return message;
    }
    "This Codex session is open in another Codex app (Codex Desktop or the CLI). Close it there and try again.".to_owned()
}

pub(super) fn open_codex_session(
    execd: &Arc<ExecdClient>,
    config: &ProviderSessionConfig,
    sink: Arc<dyn ProviderEventSink>,
) -> Result<Arc<dyn ProviderSessionHandle>, String> {
    let command = config
        .command_override
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("codex");
    let mut args = config.args_override.clone().unwrap_or_else(|| {
        vec![
            "-c".to_owned(),
            "features.realtime_conversation=true".to_owned(),
            "-c".to_owned(),
            "features.goals=true".to_owned(),
            "app-server".to_owned(),
        ]
    });
    let subcommand = args
        .iter()
        .position(|arg| arg == "app-server")
        .unwrap_or(args.len());
    let mut overrides = codex_agent_setting_args(&config.extra["agentSettings"], &|| {
        launch_cli_version(command, &config.env, config.wsl.as_ref())
    });
    let browser = config
        .mcp_servers
        .iter()
        .any(|server| matches!(server, McpServer::Http { name, .. } if name == "browser"));
    if browser && config.wsl.is_none() {
        overrides.extend(browser_skill_args(&config.env, Path::new(&config.cwd)));
    }
    args.splice(subcommand..subcommand, overrides);
    let restricted = config.restricted_mcp;
    if restricted && (!config.mcp_servers.is_empty() || !config.user_mcp_servers.is_empty()) {
        return Err("Restricted Codex sessions cannot use MCP servers.".into());
    }
    let sidecar_config = if restricted {
        None
    } else if let Some(target) = &config.wsl {
        let scope = super::terminal::SessionScope {
            cwd: target.cwd.clone(),
            command: command.to_owned(),
            env: codex_wsl_env(&config.env)?,
            wsl: true,
            distro: super::terminal::Distro::resolve(&target.distro),
        };
        super::terminal::codex_sidecar_overrides(&scope, &config.user_mcp_servers)
    } else {
        codex_bundled_sidecars::overrides(
            &config.env,
            Path::new(&config.cwd),
            &config.user_mcp_servers,
        )
    };
    let mut launch_files = Vec::new();
    let (pipe, mut mcp_servers) = if let Some(target) = &config.wsl {
        let mut users = config.user_mcp_servers.clone();
        let (mut staged, staged_env) = super::super::wsl_mcp::prepare(
            &target.distro,
            &config.mcp_servers,
            &mut users,
            &mut launch_files,
            false,
            &target.cwd,
        )?;
        let (user_mcp, user_env) = codex_user_mcp_config(&users)?;
        apply_codex_mcp(&mut staged, &user_mcp);
        if !staged_env.is_empty() || !user_env.is_empty() {
            return Err("Codex WSL cannot use desktop MCP environment grants.".into());
        }
        let mut launch = config.clone();
        launch.env = codex_wsl_env(&config.env)?;
        (
            spawn_pipe_for_config(execd, "codex", command, args, &launch, BTreeMap::new())?,
            staged,
        )
    } else {
        let (mut mcp_servers, mut mcp_env) =
            codex_builtin_mcp_config(&config.mcp_servers, None, &mut launch_files)?;
        let (user_mcp, user_env) = codex_user_mcp_config(&config.user_mcp_servers)?;
        apply_codex_mcp(&mut mcp_servers, &user_mcp);
        mcp_env.extend(user_env);
        (
            spawn_pipe_for_config(execd, "codex", command, args, config, mcp_env)?,
            mcp_servers,
        )
    };
    let cwd = config.cwd.clone();
    let (mut reader, writer) = pipe.split();
    let writer_for_handle = writer.clone();
    if restricted {
        reader.deadline = Some(Instant::now() + Duration::from_secs(30));
    }
    let mut client = CodexClient::new(reader, writer);
    client.bound_requests(|reader, deadline| std::mem::replace(&mut reader.deadline, deadline));
    client
        .initialize(
            &CodexClientInfo::new(&config.client_name, &config.client_version),
            CodexClientCapabilities {
                experimental_api: true,
                request_attestation: false,
            },
        )
        .map_err(|err| {
            let _ = writer_for_handle.close();
            if restricted {
                "Cannot initialize restricted Codex session.".to_owned()
            } else {
                err.to_string()
            }
        })?;
    let restricted_config = if restricted {
        let overrides = client
            .read_config(&cwd)
            .map_err(|_| "Cannot verify restricted Codex MCP configuration.".to_owned())
            .and_then(|response| restricted_codex_overrides(&response));
        client.reader_mut().deadline = None;
        match overrides {
            Ok(overrides) => Some(overrides),
            Err(error) => {
                let _ = writer_for_handle.close();
                return Err(error);
            }
        }
    } else {
        None
    };

    // An older app-server cannot say; its servers keep their aliases.
    if mcp_servers.is_some()
        && let Some(own) = client
            .read_config(&cwd)
            .ok()
            .and_then(|response| codex_own_servers(&response))
    {
        use_codex_names(&mut mcp_servers, &config.user_mcp_servers, &own);
    }

    let local_profile = config.extra["codexLocalProfile"].clone();
    let worker_profile = local_profile.clone();
    let mut initial_settings = CodexPromptSettings::new(&json!({
        "model":config.model, "effort":config.reasoning_effort,
        "approvalPolicy":config.approval_mode, "sandboxMode":config.sandbox_mode,
        "approvalsReviewer":config.extra["config"]["approvalsReviewer"],
        "contextSize":config.extra["config"]["contextSize"],
        "mode":config.extra["config"]["mode"], "fast":config.extra["config"]["fast"]
    }));
    initial_settings.pin_local(&local_profile);
    let mut applied = initial_settings.resume_params(
        config.resume_session_id.as_deref().unwrap_or_default(),
        &cwd,
    );
    apply_codex_mcp(&mut applied.config, &sidecar_config);
    apply_codex_mcp(&mut applied.config, &mcp_servers);
    apply_codex_mcp(&mut applied.config, &restricted_config);
    let start_params = codex_start_params(&applied, &cwd);
    let mut fresh_thread = config.resume_session_id.is_none();
    let outcome = if config.resume_session_id.is_some() {
        match client.thread_resume(&applied) {
            Err(error) if is_missing_codex_thread(&error, &applied.thread_id) => {
                fresh_thread = true;
                client.thread_start(&start_params)
            }
            result => result,
        }
    } else {
        client.thread_start(&start_params)
    }
    .map_err(|err| {
        let _ = writer_for_handle.close();
        codex_open_error(err.to_string())
    })?;

    let codex_thread_id = outcome.thread_id;
    let initial_usage_model = outcome.model.as_deref().or(config.model.as_deref());
    if config.resume_session_id.as_deref() != Some(&codex_thread_id) {
        sink.on_session_ref(&codex_thread_id);
    }
    let mut mapper = CanonicalTurnMapper::new(&config.thread_id);
    mapper.codex_items.wsl_distro = config.wsl.as_ref().map(|target| target.distro.clone());
    let mut codex_usage = codex_usage::CodexUsage::new(&codex_thread_id, fresh_thread);
    codex_usage.set_model(initial_usage_model);
    mapper.codex_usage = Some(codex_usage);
    mapper.emit_session_started(sink.as_ref());

    let broker = PendingRequestBroker::new(&config.thread_id, Arc::clone(&sink));
    let mut handler = CodexRequests::new(
        Arc::clone(&broker),
        writer_for_handle.clone(),
        &config.thread_id,
        Arc::clone(&sink),
    );
    let requests = handler.clone();
    let codex_oob_waiters = client.oob_waiters();
    let voice = Arc::new(CodexVoice::new(
        &config.thread_id,
        &codex_thread_id,
        Arc::clone(&codex_oob_waiters),
        Arc::clone(&sink),
    ));
    let worker_voice = Arc::clone(&voice);
    let worker_waiters = Arc::clone(&codex_oob_waiters);
    let voice_writer = writer_for_handle.clone();

    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let pipe_core = Arc::clone(&writer_for_handle.core);
    let pipe_pending = install_pipe_wake(&pipe_core, tx.clone());
    wake_pipe_worker(&tx, &pipe_pending);
    let pipe_tx = tx.clone();
    let exited_emitted = Arc::new(AtomicBool::new(false));
    let cancel_requested = Arc::new(AtomicBool::new(false));
    let active_codex_turn_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    let worker_sink = Arc::clone(&sink);
    let worker_thread_id = config.thread_id.clone();
    let mut worker_codex_tid = codex_thread_id.clone();
    // Shared with the session handle: a revert moves the thread to a new id.
    let session_id = Arc::new(Mutex::new(Some(codex_thread_id.clone())));
    let worker_session_id = Arc::clone(&session_id);
    let worker_exited = Arc::clone(&exited_emitted);
    let codex_turns = Arc::new(Mutex::new(BTreeMap::<String, PendingCodexTurn>::new()));
    let worker_turns = Arc::clone(&codex_turns);
    let cancel_turns = Arc::clone(&codex_turns);
    let cancel_broker = Arc::clone(&broker);
    let worker_turn_slot = Arc::clone(&active_codex_turn_id);
    let interrupt_sent = Arc::new(Mutex::new(None));
    let worker_interrupt_sent = Arc::clone(&interrupt_sent);
    applied.thread_id = worker_codex_tid.clone();
    let mut applied_window = initial_settings.window;
    let goal_epoch = Arc::new(Mutex::new(false));
    let worker_goal_epoch = Arc::clone(&goal_epoch);

    let worker = thread::Builder::new()
        .name(format!("provider-codex-{}", config.thread_id))
        .spawn(move || {
            let mut autonomous_turn: Option<String> = None;
            let mut sub_agents = CodexSubAgents::default();
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Prompt {
                        turn_id,
                        prompt,
                        segments,
                        settings,
                        ..
                    } => {
                        mapper.emit_turn_started(worker_sink.as_ref(), &turn_id);
                        // Any new prompt is the user's reply.
                        mapper.codex_items.reply_pending = false;
                        if lock_unpoisoned(&worker_turns)
                            .get(&turn_id)
                            .is_some_and(|turn| turn.cancelled)
                        {
                            lock_unpoisoned(&worker_turns).remove(&turn_id);
                            mapper.emit_turn_completed(
                                worker_sink.as_ref(),
                                &turn_id,
                                "interrupted",
                            );
                            continue;
                        }
                        let mut params = CodexTurnStartParams::text(&worker_codex_tid, &prompt);
                        params.input = codex_segment_inputs(&prompt, segments.as_ref());
                        let mut settings = settings;
                        if let Some(current) = &mut settings {
                            current.pin_local(&worker_profile);
                        }
                        let requested = settings.as_deref().unwrap_or(&initial_settings);
                        if requested.window != applied_window
                            && lock_unpoisoned(&worker_turn_slot).is_none()
                        {
                            let mut next = requested.resume_params(
                                &worker_codex_tid,
                                applied.cwd.as_deref().unwrap_or_default(),
                            );
                            apply_codex_mcp(&mut next.config, &sidecar_config);
                            apply_codex_mcp(&mut next.config, &mcp_servers);
                            apply_codex_mcp(&mut next.config, &restricted_config);
                            match client.reload_context_window(&next, &applied) {
                                Ok(true) => {
                                    applied = next;
                                    applied_window = requested.window;
                                }
                                Ok(false) => {}
                                // The turn reports whether the thread still works.
                                Err(err) => eprintln!(
                                    "poracode-hostd: Codex context window reload failed: {err}"
                                ),
                            }
                        }
                        params.settings = settings
                            .map(|s| s.turn)
                            .unwrap_or_else(|| initial_settings.turn.clone());
                        if let Some(usage) = &mut mapper.codex_usage {
                            usage.set_model(params.settings["model"].as_str());
                        }
                        sub_agents.set_defaults(
                            params.settings["model"]
                                .as_str()
                                .or_else(|| mapper.codex_usage.as_ref().and_then(|u| u.model())),
                            params.settings["effort"].as_str(),
                        );
                        let mut on_started = |codex_tid: &str| {
                            *lock_unpoisoned(&worker_turn_slot) = Some(codex_tid.to_owned());
                            let cancelled = lock_unpoisoned(&worker_turns)
                                .get_mut(&turn_id)
                                .is_some_and(|turn| {
                                    turn.remote_id = Some(codex_tid.to_owned());
                                    turn.cancelled
                                });
                            if cancelled {
                                let _ = interrupt_codex_turn(
                                    &voice_writer,
                                    &worker_codex_tid,
                                    codex_tid,
                                    &worker_interrupt_sent,
                                );
                            }
                        };
                        let mut on_notif = |notif: &CodexNotification| {
                            worker_voice.notification(notif, &voice_writer);
                            requests.observe(notif);
                            if let Some(status) = codex_thread_status(notif, &worker_codex_tid)
                                && status["type"] == "systemError"
                            {
                                codex_system_error(&mut mapper, worker_sink.as_ref(), status);
                            }
                            sub_agents.notification(
                                notif,
                                &worker_codex_tid,
                                &turn_id,
                                &mut mapper,
                                worker_sink.as_ref(),
                            );
                        };
                        let mut can_retarget = |old: &str, next: &str| {
                            let mut turns = lock_unpoisoned(&worker_turns);
                            let mut active = lock_unpoisoned(&worker_turn_slot);
                            if active.as_deref() != Some(old)
                                || turns
                                    .values()
                                    .any(|turn| turn.remote_id.as_deref() == Some(next))
                            {
                                return false;
                            }
                            let Some(owner) = turns.get_mut(&turn_id) else {
                                return false;
                            };
                            if !owner.cancelled || owner.remote_id.as_deref() != Some(old) {
                                return false;
                            }
                            owner.remote_id = Some(next.to_owned());
                            *active = Some(next.to_owned());
                            *lock_unpoisoned(&worker_interrupt_sent) = Some(next.to_owned());
                            true
                        };
                        let outcome = client.turn_start_with_interrupt_retry(
                            &params,
                            &mut on_notif,
                            &mut handler,
                            &mut on_started,
                            &mut can_retarget,
                        );
                        lock_unpoisoned(&worker_turns).remove(&turn_id);
                        match outcome {
                            Ok(outcome) => {
                                *lock_unpoisoned(&worker_turn_slot) = None;
                                emit_codex_turn_error(
                                    &mut mapper,
                                    worker_sink.as_ref(),
                                    &outcome.turn,
                                );
                                let state = match outcome.turn.status.as_str() {
                                    "interrupted" => "interrupted",
                                    "cancelled" => "cancelled",
                                    "failed" => "failed",
                                    _ => "completed",
                                };
                                if state == "interrupted"
                                    && lock_unpoisoned(&worker_interrupt_sent).as_deref()
                                        == Some(outcome.turn.id.as_str())
                                {
                                    terminate_codex_terminals(
                                        voice_writer.clone(),
                                        Arc::clone(&worker_waiters),
                                        worker_codex_tid.clone(),
                                        mapper.codex_items.take_commands(&outcome.turn.id),
                                    );
                                }
                                complete_codex_turn(
                                    &mut mapper,
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    state,
                                );
                            }
                            // A refused or unanswered request leaves the connection usable.
                            Err(
                                err
                                @ (CodexClientError::Rpc { .. } | CodexClientError::TimedOut(_)),
                            ) => {
                                *lock_unpoisoned(&worker_turn_slot) = None;
                                emit_codex_error(
                                    &mut mapper,
                                    worker_sink.as_ref(),
                                    server_error_text(&err.to_string()),
                                    &Value::Null,
                                );
                                // Before the turn ends, so it never looks finished.
                                worker_sink
                                    .on_status_change(ThreadStatus::Error, ThreadAttention::Error);
                                complete_codex_turn(
                                    &mut mapper,
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                            }
                            Err(err) => {
                                *lock_unpoisoned(&worker_turn_slot) = None;
                                mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                mapper.emit_turn_completed(
                                    worker_sink.as_ref(),
                                    &turn_id,
                                    "failed",
                                );
                                break;
                            }
                        }
                    }
                    WorkerCommand::Rollback { revert, reply } => {
                        let target = match revert {
                            Revert::Plan(num_turns) => {
                                let _ = reply.send(plan_codex_revert(
                                    &mut client,
                                    &worker_codex_tid,
                                    num_turns,
                                ));
                                continue;
                            }
                            Revert::Turns(num_turns) => {
                                plan_codex_revert(&mut client, &worker_codex_tid, num_turns)
                            }
                            Revert::Anchor(target) => Ok(target),
                        };
                        let replaced = target.and_then(|target| {
                            apply_codex_revert(&mut client, &worker_codex_tid, &applied, &target)
                        });
                        let result = replaced.map(|replaced| {
                            *lock_unpoisoned(&worker_turn_slot) = None;
                            let Some(next) = replaced else {
                                return Value::Null;
                            };
                            let old = std::mem::replace(&mut worker_codex_tid, next.clone());
                            applied.thread_id.clone_from(&next);
                            *lock_unpoisoned(&worker_session_id) = Some(next.clone());
                            worker_voice.retarget(&voice_writer, &next);
                            if let Some(usage) = &mut mapper.codex_usage {
                                usage.replace_scope(&next);
                            }
                            worker_sink.on_session_ref(&next);
                            // The revert stands even if the old thread stays loaded.
                            let _ = client.thread_unsubscribe(&old);
                            Value::Null
                        });
                        let _ = reply.send(result);
                    }
                    WorkerCommand::HydrateGoal { goal } => {
                        let edited = lock_unpoisoned(&worker_goal_epoch);
                        if !mapper.goal_seen && !*edited {
                            map_codex_notification(
                                &CodexNotification::Other {
                                    method: "thread/goal/updated".to_owned(),
                                    params: json!({"threadId": worker_codex_tid, "goal": goal}),
                                },
                                &worker_codex_tid,
                                "",
                                &mut mapper,
                                worker_sink.as_ref(),
                            );
                        }
                    }
                    WorkerCommand::PipeReady => {
                        pipe_pending.store(false, Ordering::Release);
                        if !client.has_buffered_input() && !pipe_has_data(&pipe_core) {
                            continue;
                        }
                        let mut on_notif = |notif: &CodexNotification| {
                            worker_voice.notification(notif, &voice_writer);
                            requests.observe(notif);
                            match notif {
                                CodexNotification::TurnStarted { thread_id, turn_id }
                                    if thread_id == &worker_codex_tid
                                        && lock_unpoisoned(&worker_turn_slot).is_none() =>
                                {
                                    *lock_unpoisoned(&worker_turn_slot) = Some(turn_id.clone());
                                    autonomous_turn = Some(turn_id.clone());
                                    mapper.emit_turn_started(worker_sink.as_ref(), turn_id);
                                }
                                CodexNotification::TurnCompleted { thread_id, turn }
                                    if thread_id == &worker_codex_tid
                                        && lock_unpoisoned(&worker_turn_slot).as_deref()
                                            == Some(turn.id.as_str()) =>
                                {
                                    *lock_unpoisoned(&worker_turn_slot) = None;
                                    autonomous_turn = None;
                                    emit_codex_turn_error(&mut mapper, worker_sink.as_ref(), turn);
                                    let state = match turn.status.as_str() {
                                        "interrupted" => "interrupted",
                                        "cancelled" => "cancelled",
                                        "failed" => "failed",
                                        _ => "completed",
                                    };
                                    if state == "interrupted"
                                        && lock_unpoisoned(&worker_interrupt_sent).as_deref()
                                            == Some(turn.id.as_str())
                                    {
                                        terminate_codex_terminals(
                                            voice_writer.clone(),
                                            Arc::clone(&worker_waiters),
                                            worker_codex_tid.clone(),
                                            mapper.codex_items.take_commands(&turn.id),
                                        );
                                    }
                                    complete_codex_turn(
                                        &mut mapper,
                                        worker_sink.as_ref(),
                                        &turn.id,
                                        state,
                                    );
                                }
                                CodexNotification::Other { method, params }
                                    if method == "thread/status/changed"
                                        && params["threadId"] == worker_codex_tid
                                        && matches!(
                                            params["status"]["type"].as_str(),
                                            Some("idle" | "systemError")
                                        ) =>
                                {
                                    let failed = params["status"]["type"] == "systemError";
                                    if let Some(turn) = autonomous_turn.take() {
                                        *lock_unpoisoned(&worker_turn_slot) = None;
                                        if failed {
                                            codex_system_error(
                                                &mut mapper,
                                                worker_sink.as_ref(),
                                                &params["status"],
                                            );
                                        }
                                        complete_codex_turn(
                                            &mut mapper,
                                            worker_sink.as_ref(),
                                            &turn,
                                            if failed { "failed" } else { "completed" },
                                        );
                                    }
                                }
                                _ => {}
                            }
                            sub_agents.notification(
                                notif,
                                &worker_codex_tid,
                                "",
                                &mut mapper,
                                worker_sink.as_ref(),
                            );
                        };
                        match client.pump_idle_message(&mut on_notif, &mut handler) {
                            Ok(true) => {}
                            Ok(false) => break,
                            Err(err) => {
                                mapper.emit_error(worker_sink.as_ref(), &err.to_string());
                                break;
                            }
                        }
                    }
                    WorkerCommand::Close => break,
                }
                if client.has_buffered_input() || pipe_has_data(&pipe_core) {
                    wake_pipe_worker(&pipe_tx, &pipe_pending);
                }
            }
            requests.cancel_all();
            sub_agents.end_session(worker_sink.as_ref());
            mapper.end_codex_session(worker_sink.as_ref());
            emit_session_exited_once(
                &worker_exited,
                worker_sink.as_ref(),
                &worker_thread_id,
                None,
            );
        })
        .map_err(|err| {
            let _ = writer_for_handle.close();
            format!("failed to spawn Codex worker thread: {err}")
        })?;

    let cancel_turn_slot = Arc::clone(&active_codex_turn_id);
    let steer_turn_slot = Arc::clone(&active_codex_turn_id);
    let revert_tx = tx.clone();
    let revert = Arc::new(move |revert: Revert| -> Result<Value, String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        revert_tx
            .send(WorkerCommand::Rollback {
                revert,
                reply: reply_tx,
            })
            .map_err(|_| "Codex session worker exited".to_owned())?;
        reply_rx
            .recv_timeout(Duration::from_secs(30))
            .map_err(|_| "Codex rollback timed out or worker disconnected".to_owned())?
    });
    let rollback = Arc::clone(&revert);
    let rollback_fn: RollbackSessionFn = Box::new(move |num_turns| {
        if num_turns == 0 {
            return Ok(());
        }
        rollback(Revert::Turns(num_turns)).map(|_| ())
    });
    let plan = Arc::clone(&revert);
    let create_anchor_fn: CreateAnchorFn = Box::new(move |num_turns| {
        plan(Revert::Plan(num_turns)).map(|data| Some(json!({"version": 1, "data": data})))
    });

    // Anchors that only carry a count are relative, so they are applied once
    // per session and only to the thread they were taken from.
    let applied_anchors: Arc<Mutex<BTreeSet<String>>> = Arc::new(Mutex::new(BTreeSet::new()));
    let restore_session_id = Arc::clone(&session_id);
    let restore_anchor_fn: RestoreAnchorFn = Box::new(move |anchor| {
        if anchor["version"].as_u64() != Some(1) {
            return Err("Unsupported Codex revert anchor version".to_owned());
        }
        let data = &anchor["data"];
        if matches!(data["variant"].as_str(), Some("fork" | "empty")) {
            return revert(Revert::Anchor(data.clone())).map(|_| ());
        }
        if let Some(tid) = data["sourceThreadId"].as_str()
            && lock_unpoisoned(&restore_session_id).as_deref() != Some(tid)
        {
            return Err("Revert anchor belongs to a different Codex thread".to_owned());
        }
        let num_turns = data["numTurns"]
            .as_u64()
            .filter(|n| *n >= 1)
            .ok_or_else(|| "Codex revert anchor missing valid numTurns".to_owned())?;
        let anchor_id = data["anchorId"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_default();
        if !anchor_id.is_empty() && lock_unpoisoned(&applied_anchors).contains(&anchor_id) {
            return Ok(());
        }
        revert(Revert::Turns(num_turns))?;
        if !anchor_id.is_empty() {
            lock_unpoisoned(&applied_anchors).insert(anchor_id);
        }
        Ok(())
    });

    if config.resume_session_id.is_some() {
        let request_id = format!("poracode-goal-hydrate-{}", Uuid::new_v4());
        let (reply_tx, reply_rx) = mpsc::channel();
        lock_unpoisoned(&codex_oob_waiters).insert(request_id.clone(), reply_tx);
        let line = json!({
            "jsonrpc": "2.0", "id": request_id, "method": "thread/goal/get",
            "params": {"threadId": codex_thread_id}
        })
        .to_string();
        if writer_for_handle.write_line(&line).is_ok() {
            let hydrate_tx = tx.clone();
            // The transport owner continues processing messages while this waits.
            // A late response remains registered until delivered so it cannot disrupt the session.
            let _ = thread::Builder::new()
                .name("codex-goal-hydration".into())
                .spawn(move || {
                    if let Ok(Ok(response)) = reply_rx.recv_timeout(Duration::from_secs(15))
                        && let Some(goal) = response.get("goal").filter(|goal| goal.is_object())
                    {
                        let _ = hydrate_tx.send(WorkerCommand::HydrateGoal { goal: goal.clone() });
                    }
                });
        } else {
            lock_unpoisoned(&codex_oob_waiters).remove(&request_id);
        }
    }

    let goal_writer = writer_for_handle.clone();
    let goal_session_id = Arc::clone(&session_id);
    let goal_waiters = Arc::clone(&codex_oob_waiters);
    let goal_fn: GoalSessionFn = Box::new(move |action, objective| {
        if action != "compact" {
            *lock_unpoisoned(&goal_epoch) = true;
        }
        let request = |method: &str, params: Value| -> Result<Value, String> {
            let request_id = format!("poracode-goal-{}", Uuid::new_v4());
            let (reply_tx, reply_rx) = mpsc::channel();
            lock_unpoisoned(&goal_waiters).insert(request_id.clone(), reply_tx);
            let line = json!({"jsonrpc":"2.0", "id":request_id, "method":method, "params":params})
                .to_string();
            if let Err(err) = goal_writer.write_line(&line) {
                lock_unpoisoned(&goal_waiters).remove(&request_id);
                return Err(err);
            }
            match reply_rx.recv_timeout(Duration::from_secs(15)) {
                Ok(result) => result,
                Err(_) => {
                    lock_unpoisoned(&goal_waiters).remove(&request_id);
                    let _ = goal_writer.close();
                    Err("Codex goal request timed out or session disconnected".to_owned())
                }
            }
        };
        let goal_thread_id = lock_unpoisoned(&goal_session_id)
            .clone()
            .ok_or_else(|| "no active Codex thread id".to_owned())?;
        let (method, params) = codex_goal_request(&goal_thread_id, action, objective)?;
        if action == "replace" {
            let current = request("thread/goal/get", json!({"threadId":goal_thread_id}))?;
            if current.get("goal").is_some_and(|goal| !goal.is_null()) {
                request("thread/goal/clear", json!({"threadId":goal_thread_id}))?;
            }
        }
        request(method, params).map(|_| ()).map_err(|error| {
            if action != "compact" {
                return error;
            }
            let detail = server_error_text(&error);
            format!("Codex could not compact the conversation: {detail}")
        })
    });

    let steer_fn: SteerSessionFn =
        Box::new(move |writer, session_id, _, prompt, config, segments| {
            let Some(tid) = session_id else {
                return Err("no active Codex thread id".to_owned());
            };
            let expected_turn_id = lock_unpoisoned(&steer_turn_slot)
                .clone()
                .ok_or_else(|| "Codex has no active turn to steer".to_owned())?;
            if let Some(config) = config {
                let mut current = CodexPromptSettings::new(config);
                current.pin_local(&local_profile);
                let mut settings = current.turn;
                settings["threadId"] = json!(tid);
                let settings_id = format!("poracode-steer-{}", Uuid::new_v4());
                let line = json!({
                    "jsonrpc": "2.0",
                    "id": settings_id,
                    "method": "thread/settings/update",
                    "params": settings,
                })
                .to_string();
                // A failed or slow update must not cost the user the steer.
                if let Err(error) = send_oob_line_within(
                    writer,
                    &codex_oob_waiters,
                    &settings_id,
                    &line,
                    Duration::from_secs(3),
                ) {
                    eprintln!(
                        "poracode-hostd: thread/settings/update failed while steering: {error}"
                    );
                }
            }
            let steer_id = format!("poracode-steer-{}", Uuid::new_v4());
            let line = json!({
            "jsonrpc": "2.0",
            "id": steer_id,
            "method": "turn/steer",
            "params": {
                "threadId": tid,
                "expectedTurnId": expected_turn_id,
                "input": codex_segment_inputs(prompt, segments).iter().map(|input| match input {
                    CodexInput::Text(text) => json!({"type":"text","text":text,"text_elements":[]}),
                    CodexInput::Raw(value) => value.clone(),
                }).collect::<Vec<_>>(),
            }
        })
        .to_string();
            send_oob_steer_line(writer, &codex_oob_waiters, &steer_id, &line)
        });

    let on_close_hook: Option<Box<dyn Fn() + Send + Sync>> = if launch_files.is_empty() {
        None
    } else {
        let files = Mutex::new(launch_files);
        Some(Box::new(move || lock_unpoisoned(&files).clear()))
    };

    Ok(Arc::new(StdioSessionHandle {
        codex_turns: Some(codex_turns),
        provider_id: config.provider_id.clone(),
        thread_id: config.thread_id.clone(),
        session_id,
        lane: RuntimeLane::CodexJsonRpc,
        tx: Mutex::new(Some(tx)),
        worker: Mutex::new(Some(worker)),
        broker,
        pipe_writer: writer_for_handle,
        cancel_fn: Box::new(move |writer, session_id, local_id| {
            let Some(tid) = session_id else {
                return Err("no active Codex thread id".to_owned());
            };
            let remote = {
                let mut pending = lock_unpoisoned(&cancel_turns);
                if let Some(turn) = local_id.and_then(|id| pending.get_mut(id)) {
                    turn.cancelled = true;
                    turn.remote_id.clone()
                } else {
                    lock_unpoisoned(&cancel_turn_slot)
                        .clone()
                        .filter(|id| local_id.is_none_or(|target| target == id))
                }
            };
            if let Some(turn_id) = remote {
                cancel_broker.cancel_all();
                interrupt_codex_turn(writer, tid, &turn_id, &interrupt_sent)?;
            }
            Ok(())
        }),
        steer_fn: Some(steer_fn),
        steer_keeps_message: false,
        rollback_fn: Some(rollback_fn),
        create_anchor_fn: Some(create_anchor_fn),
        restore_anchor_fn: Some(restore_anchor_fn),
        goal_fn: Some(goal_fn),
        voice: config.extra["codexLocalProfile"].is_null().then_some(voice),
        active_turn_id: Mutex::new(None),
        cancel_requested,
        acp_dispatch: None,
        acp_terminals: None,
        closed: AtomicBool::new(false),
        exited_emitted,
        sink,
        on_close_hook,
    }))
}
