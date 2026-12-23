//! fx's ACP updates. Tool output arrives as JSON envelopes, `subagent` calls
//! launch agents, and one stream of assistant text holds separate messages and
//! "[context]" diagnostics.

use std::collections::HashSet;
use std::sync::LazyLock;

use poracode_supervisor::acp_client::SessionUpdate;
use regex::Regex;
use serde_json::{Value, json};

use super::ProviderEventSink;
use super::acp_profiles::UpdateReader;
use super::canonical_mapper::CanonicalTurnMapper;

const NOTICE: &str = "[context] ";

/// The message boundaries and notices in the assistant text.
#[derive(Default)]
pub(super) struct Messages {
    /// The `messageId` of the last chunk that was a reply.
    previous: Option<String>,
    notices: HashSet<String>,
}

impl UpdateReader for Messages {
    fn read(
        &mut self,
        update: &SessionUpdate,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) -> bool {
        let payload = &update.payload;
        if payload["sessionUpdate"] != "agent_message_chunk" {
            return false;
        }
        let Some(id) = payload["messageId"].as_str().filter(|id| !id.is_empty()) else {
            return false;
        };
        let text = payload["content"]["text"]
            .as_str()
            .filter(|_| payload["content"]["type"] == "text");
        // Only the chunk that opens a message can open a notice. A notice is
        // no boundary: the reply before it may resume under the same id.
        let notice = self.notices.contains(id)
            || (self.previous.as_deref() != Some(id)
                && text.is_some_and(|text| text.starts_with(NOTICE)));
        if notice {
            self.notices.insert(id.to_owned());
            if let Some(message) = text.map(str::trim).filter(|text| !text.is_empty()) {
                sink.on_runtime_event(json!({
                    "type": "warning",
                    "threadId": mapper.thread_id,
                    "message": message,
                }));
            }
            return text.is_some();
        }
        if self
            .previous
            .replace(id.to_owned())
            .is_some_and(|previous| previous != id)
        {
            mapper.close_assistant(sink);
            mapper.close_reasoning(sink);
        }
        false
    }
}

/// What is known about the calls, which later updates do not repeat.
#[derive(Default)]
pub(super) struct Shape {
    subagents: HashSet<String>,
    mcp: HashSet<String>,
}

impl Shape {
    /// Rewrite one session update. `false` would drop it.
    pub(super) fn update(&mut self, update: &mut Value) -> bool {
        if !matches!(
            update["sessionUpdate"].as_str(),
            Some("tool_call" | "tool_call_update")
        ) {
            return true;
        }
        let id = update["toolCallId"].as_str().unwrap_or("").to_owned();
        if !id.is_empty() {
            if update["name"] == "subagent" {
                self.subagents.insert(id.clone());
            }
            if update["_meta"]["fx"]["toolCall"]["mcp"].is_object() {
                self.mcp.insert(id.clone());
            }
        }
        let call = Call {
            subagent: self.subagents.contains(&id),
            mcp: self.mcp.contains(&id),
            failed: update["status"] == "failed",
        };
        if call.subagent {
            launch(update);
        }
        if let Some(content) = update.get_mut("content").and_then(Value::as_array_mut) {
            *content = std::mem::take(content)
                .into_iter()
                .flat_map(|entry| call.unwrapped(&entry).unwrap_or_else(|| vec![entry]))
                .collect();
        }
        true
    }
}

/// A `run` action launches an agent; `message` talks to one and stays a plain
/// call.
fn launch(update: &mut Value) {
    if update["rawInput"]["action"] != "run" {
        return;
    }
    let Some(task) = update["rawInput"]["task"].as_str().map(str::to_owned) else {
        return;
    };
    let title = update["title"].as_str().unwrap_or("").trim();
    let named = title
        .strip_prefix("Subagent")
        .and_then(|rest| rest.trim_start().strip_prefix('·'))
        .unwrap_or(title)
        .trim();
    let description: String = if named.is_empty() {
        let first = task.split('\n').next().unwrap_or("").trim();
        first.chars().take(80).collect()
    } else {
        named.to_owned()
    };
    // The row is labelled by the title ahead of `description`.
    update["title"] = json!(description);
    update["rawInput"]["_toolName"] = json!("task");
    update["rawInput"]["prompt"] = json!(task);
    update["rawInput"]["description"] = json!(description);
}

#[derive(Clone, Copy)]
struct Call {
    subagent: bool,
    mcp: bool,
    failed: bool,
}

impl Call {
    /// The entries a content entry stands for, when it wraps them.
    fn unwrapped(self, entry: &Value) -> Option<Vec<Value>> {
        if entry["type"] != "content" || entry["content"]["type"] != "text" {
            return None;
        }
        let text = entry["content"]["text"].as_str()?;
        let with_text = |text: String| {
            let mut entry = entry.clone();
            entry["content"]["text"] = json!(text);
            vec![entry]
        };
        let envelope = serde_json::from_str::<Value>(text.trim())
            .ok()
            .filter(Value::is_object);
        let Some(envelope) = envelope else {
            return self
                .mcp
                .then(|| truncated_mcp_text(text))
                .flatten()
                .map(with_text);
        };
        // A sub-agent result, then an MCP result, then an fx tool error.
        if self.subagent
            && let Some(text) = subagent_text(&envelope)
        {
            return Some(with_text(text));
        }
        if self.mcp
            && let Some(entries) = mcp_entries(&envelope)
        {
            return Some(entries);
        }
        self.failed
            .then(|| tool_error(&envelope))
            .flatten()
            .map(with_text)
    }
}

fn filled(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.trim().is_empty())
}

/// `{ok, result, error_code}`: the text the sub-agent produced.
fn subagent_text(envelope: &Value) -> Option<String> {
    let text = if envelope["ok"].as_bool()? {
        filled(&envelope["result"])
    } else {
        filled(&envelope["error"])
            .or_else(|| filled(&envelope["error"]["message"]))
            .or_else(|| filled(&envelope["result"]))
            .or_else(|| filled(&envelope["error_code"]))
    };
    text.map(str::to_owned)
}

/// `{server, tool, result: {content}}`: one entry per item.
fn mcp_entries(envelope: &Value) -> Option<Vec<Value>> {
    let items = envelope["result"]["content"]
        .as_array()
        .filter(|items| !items.is_empty())?;
    items
        .iter()
        .map(|item| {
            matches!(
                item["type"].as_str(),
                Some("text" | "image" | "audio" | "resource_link" | "resource")
            )
            .then(|| json!({"type": "content", "content": item}))
        })
        .collect()
}

/// `{error: {type, tool_name, message}}`, fx's own tool errors. A failed
/// command's output arrives unwrapped, so both names are required.
fn tool_error(envelope: &Value) -> Option<String> {
    let error = &envelope["error"];
    filled(&error["type"])?;
    filled(&error["tool_name"])?;
    let message = filled(&error["message"])?;
    Some(match filled(&error["details"]["error"]) {
        Some(detail) if detail != message => format!("{message}: {detail}"),
        _ => message.to_owned(),
    })
}

/// The start of a wrapper, then as much of its first text as holds only whole
/// escapes.
static CUT_MCP: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(concat!(
        r#"^\{"server":"(?:[^"\\]|\\.)*","tool":"(?:[^"\\]|\\.)*","#,
        r#""result":\{"content":\[\{"type":"text","text":""#,
        r#"((?:[^"\\]|\\u[0-9a-fA-F]{4}|\\[^u])*)("?)"#,
    ))
    .ok()
});

/// fx cuts tool output in updates at about 200 characters, so a long MCP
/// wrapper does not parse. The readable start of its first text stands in.
fn truncated_mcp_text(text: &str) -> Option<String> {
    let found = CUT_MCP.as_ref()?.captures(text.trim_start())?;
    let decoded: String = serde_json::from_str(&format!("\"{}\"", &found[1])).ok()?;
    Some(if found[2].is_empty() {
        format!("{decoded}…")
    } else {
        decoded
    })
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests;
