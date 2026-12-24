//! Tool rows of a Pi session.

use std::collections::HashMap;
use std::sync::LazyLock;

use poracode_supervisor::pi_client::{PiToolExecutionEnd, PiToolExecutionStart};
use regex::Regex;
use serde_json::{Value, json};

use super::ProviderEventSink;
use super::canonical_mapper::CanonicalTurnMapper;
use super::codex_items::is_attachment_path;
use super::opencode_tools::is_chat_video;

static SUB_AGENT: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new("(?i)subagent|sub-agent|delegate|spawn|task").ok());

/// The arguments of the running calls, which Pi does not repeat at their end.
#[derive(Default)]
pub(super) struct Tools {
    args: HashMap<String, Value>,
}

fn kind(name: &str) -> &'static str {
    match name.to_ascii_lowercase().as_str() {
        "read" | "ls" => "read",
        "edit" | "write" => "edit",
        "grep" | "find" | "search" => "search",
        "bash" | "exec" | "shell" => "execute",
        _ => "other",
    }
}

fn item_type(name: &str) -> &'static str {
    if name.starts_with("mcp__") {
        "mcp_tool_call"
    } else {
        "tool_call"
    }
}

fn row(name: &str, status: &str) -> Value {
    let mut row = json!({ "name": name, "title": name, "kind": kind(name), "status": status });
    if let Some(server) = name
        .strip_prefix("mcp__")
        .and_then(|rest| rest.split("__").next())
        .filter(|server| !server.is_empty())
    {
        row["serverId"] = json!(server);
    }
    if SUB_AGENT.as_ref().is_some_and(|names| names.is_match(name)) {
        row["isSubAgent"] = json!(true);
    }
    if name.starts_with("mcp__crossagents__") {
        row["isCrossagent"] = json!(true);
    }
    row
}

fn blocks(result: &Value) -> impl Iterator<Item = &Value> {
    result["content"].as_array().into_iter().flatten()
}

/// Whether the result carries an app page or a video, which the chat reads
/// from the whole result rather than from its text.
fn has_media(result: &Value) -> bool {
    result["isError"] != true
        && blocks(result).any(|block| {
            let resource = match block["type"].as_str() {
                Some("resource") => &block["resource"],
                Some("resource_link") => block,
                _ => return false,
            };
            let Some(uri) = resource["uri"].as_str() else {
                return false;
            };
            (block["type"] == "resource" && uri.starts_with("ui://"))
                || is_chat_video(uri, resource["mimeType"].as_str())
        })
}

/// What the row shows as its result.
fn shown(result: &Value) -> Value {
    // An MCP server's own result is kept beside Pi's text copy of it.
    let own = &result["details"];
    if let Some(media) = [own, result].into_iter().find(|value| has_media(value)) {
        return media.clone();
    }
    let texts: Vec<&str> = blocks(result)
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .collect();
    if texts.is_empty() {
        result.clone()
    } else {
        json!(texts.join("\n"))
    }
}

/// Pictures in the result, except the user's own attachment being read back.
fn images(name: &str, args: Option<&Value>, result: &Value) -> Vec<String> {
    let path = args.and_then(|args| {
        ["path", "file_path", "filePath"]
            .iter()
            .find_map(|key| args[*key].as_str())
    });
    if kind(name) == "read" && path.is_some_and(is_attachment_path) {
        return Vec::new();
    }
    blocks(result)
        .filter(|block| block["type"] == "image")
        .filter_map(|block| {
            let (mime, data) = (block["mimeType"].as_str()?, block["data"].as_str()?);
            Some(format!("data:{mime};base64,{data}"))
        })
        .collect()
}

impl Tools {
    pub(super) fn started(
        &mut self,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
        call: &PiToolExecutionStart,
    ) {
        let mut payload = row(&call.tool_name, "running");
        if let Some(args) = &call.args {
            payload["args"] = args.clone();
            self.args.insert(call.tool_call_id.clone(), args.clone());
        }
        let item_type = item_type(&call.tool_name);
        mapper.emit_item(sink, &call.tool_call_id, None, item_type, payload, false);
    }

    /// Output of a call that is still running.
    pub(super) fn progressed(
        &mut self,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
        event: &Value,
    ) {
        let (Some(id), Some(name)) = (event["toolCallId"].as_str(), event["toolName"].as_str())
        else {
            return;
        };
        if !mapper.open_tools.contains_key(id) {
            return;
        }
        let mut payload = row(name, "running");
        if let Some(args) = event.get("args") {
            payload["args"] = args.clone();
            self.args.insert(id.to_owned(), args.clone());
        }
        if let Some(partial) = event.get("partialResult") {
            payload["result"] = shown(partial);
        }
        mapper.emit_item(sink, id, None, item_type(name), payload, false);
    }

    pub(super) fn ended(
        &mut self,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
        call: &PiToolExecutionEnd,
    ) {
        let started = self.args.remove(&call.tool_call_id);
        let args = call.raw.get("args").or(started.as_ref());
        let status = if call.is_error { "error" } else { "success" };
        let mut payload = row(&call.tool_name, status);
        if let Some(result) = &call.result {
            payload["result"] = shown(result);
            let images = images(&call.tool_name, args, result);
            if !images.is_empty() {
                payload["images"] = json!(images);
            }
        }
        let item_type = item_type(&call.tool_name);
        mapper.emit_item(sink, &call.tool_call_id, None, item_type, payload, true);
    }
}
