//! Kimi's ACP modes, mid-turn input and the shape of its `Agent` calls.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value, json};

use super::acp_modes::{ModeProfile, Posture, standard_mode};
use super::acp_steering::{SteeringProfile, SteeringWire};
use super::mcp_delivery::McpAssumption;

pub(super) const STEERING: SteeringProfile = SteeringProfile {
    offered: |init| init.meta["steering"]["supported"] == true,
    accepts_non_text: true,
    replies_in_new_message: false,
    wire: SteeringWire::Extension {
        method: "_session/steering",
        requires_prompt: |reply| match reply["outcome"].as_str() {
            Some("injected") => Ok(false),
            Some("promptRequired") if reply["reason"] == "noRunningTurn" => Ok(true),
            _ => Err("unexpected Kimi steering acknowledgement"),
        },
    },
};

/// Full access is Kimi's auto mode, and Kimi's own requests always reach the
/// user.
pub(super) const MODES: ModeProfile = ModeProfile {
    resolve: |posture, available| {
        let posture = match posture.policy {
            Some("bypassPermissions") => Posture {
                policy: Some("auto"),
                ..*posture
            },
            _ => *posture,
        };
        standard_mode(&posture, available)
    },
    host_approves: |_, _| false,
};

/// Kimi rejects the standard stdio server shape, and ACP has no capability
/// flag that would say so (MoonshotAI/kimi-code#3069).
pub(super) const MCP: McpAssumption = McpAssumption {
    http: false,
    stdio_may_fail: true,
};

/// The title a launch takes once Kimi knows what it is launching.
static LAUNCH_TITLE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)^Launching\s+(background\s+)?([\w-]+)\s+agent:\s*(.*)$").ok()
});

/// The lines a detached launch answers with while its agent keeps running.
static RECEIPT: LazyLock<[Option<Regex>; 3]> = LazyLock::new(|| {
    [
        Regex::new(r"(?i)\bstatus:\s*running\b").ok(),
        Regex::new(r"(?i)\bautomatic_notification:\s*true\b").ok(),
        Regex::new(r"(?im)^task_id:\s*\S+").ok(),
    ]
});

static SUMMARY: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?is)(?:^|\n)\[summary\]\s*\n(.*)$").ok());

/// What is known about each `Agent` call. Kimi names it `Agent` first and fills
/// in the rest over later updates.
#[derive(Default)]
pub(super) struct Shape {
    agents: HashMap<String, Map<String, Value>>,
}

impl Shape {
    /// Rewrite one session update. `false` would drop it.
    pub(super) fn update(&mut self, update: &mut Value) -> bool {
        let opening = update["sessionUpdate"] == "tool_call";
        if !opening && update["sessionUpdate"] != "tool_call_update" {
            return true;
        }
        let Some(id) = update["toolCallId"].as_str().map(str::to_owned) else {
            return true;
        };
        let title = update["title"].as_str().unwrap_or("").trim().to_owned();
        let launch = LAUNCH_TITLE
            .as_ref()
            .and_then(|pattern| pattern.captures(&title));
        let first = opening && title.eq_ignore_ascii_case("agent");
        if !self.agents.contains_key(&id) && !first && launch.is_none() {
            return true;
        }
        let done = matches!(update["status"].as_str(), Some("completed" | "failed"));
        let streamed = content_text(&update["content"]);
        let input = update["rawInput"].as_object().cloned().or_else(|| {
            // Partial fragments do not parse; the finished object does.
            serde_json::from_str(streamed.as_deref()?.trim()).ok()
        });
        let known = self.agents.entry(id.clone()).or_default();
        known.extend(input.unwrap_or_default());
        if let Some(launch) = &launch {
            known.insert("subagent_type".into(), json!(launch[2].to_lowercase()));
            let description = launch[3].trim();
            if !description.is_empty() {
                known.insert("description".into(), json!(description));
            }
        }
        let text = update["rawOutput"]
            .as_str()
            .filter(|text| !text.trim().is_empty())
            .map(str::to_owned)
            .or(streamed)
            .unwrap_or_default();
        let receipt = done
            && RECEIPT
                .iter()
                .all(|line| line.as_ref().is_some_and(|line| line.is_match(&text)));
        let background = receipt
            || launch.is_some_and(|launch| launch.get(1).is_some())
            || known.get("run_in_background") == Some(&Value::Bool(true));
        if background {
            known.insert("background".into(), Value::Bool(true));
        }
        let mut arguments = known.clone();
        arguments.insert("_toolName".into(), json!("task"));
        update["rawInput"] = Value::Object(arguments);
        if !done || receipt {
            // The content so far is the arguments, or the launch receipt.
            if let Some(fields) = update.as_object_mut() {
                fields.remove("content");
                fields.remove("rawOutput");
            }
        } else if let Some(summary) = update["rawOutput"].as_str().and_then(summary_of) {
            update["rawOutput"] = json!(summary);
        }
        if receipt && update["status"] == "completed" {
            update["status"] = json!("in_progress");
        } else if done {
            self.agents.remove(&id);
        }
        true
    }
}

fn summary_of(output: &str) -> Option<String> {
    let found = SUMMARY.as_ref()?.captures(output)?[1].trim().to_owned();
    (!found.is_empty()).then_some(found)
}

fn content_text(content: &Value) -> Option<String> {
    let text: Vec<&str> = content
        .as_array()?
        .iter()
        .filter(|entry| entry["type"] == "content")
        .filter_map(|entry| entry["content"]["text"].as_str())
        .collect();
    (!text.is_empty()).then(|| text.join("\n"))
}

/// Kimi streams a call's arguments as JSON text in its content instead of
/// `rawInput`.
pub(super) fn arguments_from_content(call: &mut Value) {
    if !call["rawInput"].is_null()
        || matches!(call["status"].as_str(), Some("completed" | "failed"))
    {
        return;
    }
    let Some(text) = content_text(&call["content"]) else {
        return;
    };
    // Partial fragments do not parse; the finished object does.
    if let Ok(Value::Object(arguments)) = serde_json::from_str(text.trim()) {
        call["rawInput"] = Value::Object(arguments);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_confirmed_idle_steer_requires_another_prompt() {
        let SteeringWire::Extension {
            requires_prompt, ..
        } = STEERING.wire
        else {
            unreachable!("Kimi steering uses a separate request")
        };
        assert_eq!(
            requires_prompt(&json!({"outcome":"promptRequired","reason":"noRunningTurn"})),
            Ok(true)
        );
        assert_eq!(requires_prompt(&json!({"outcome":"injected"})), Ok(false));
        assert!(requires_prompt(&json!({"outcome":"unknown"})).is_err());
    }
}
