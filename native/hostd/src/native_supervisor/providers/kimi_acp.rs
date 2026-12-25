//! Kimi's ACP modes, mid-turn input and the shape of its `Agent` calls.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value, json};

use super::acp_meta_tools::BACKGROUND_META;
use super::acp_modes::{ModeProfile, Posture, standard_mode};
use super::acp_steering::{SteeringProfile, SteeringWire};
use super::kimi_background::TASK_META;
use super::mcp_delivery::McpAssumption;
use super::session_follow;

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

/// Kimi answers with `auth_required` for a plan without the chosen model too.
/// Its own words name the plan and where to change it.
pub(super) fn rejected_sign_in(message: &str, _: Option<&Value>) -> Option<bool> {
    message.contains("subscription does not").then_some(false)
}

/// Kimi ends the turn with no reply when another process holds its credential
/// file while it renews the sign-in. Only its stderr says so.
pub(super) fn empty_response_error(stderr: &str) -> &'static str {
    let stderr = stderr.to_lowercase();
    let says = |word: &str| stderr.contains(word);
    let locked = says("kimi-code.json")
        && says("rename")
        && [
            "eperm",
            "ebusy",
            "operation not permitted",
            "access is denied",
        ]
        .into_iter()
        .any(says);
    if locked {
        "Kimi Code could not update its credentials because another process is using the credential file. Close other Poracode or Kimi Code processes, then retry."
    } else {
        "Kimi Code ended the turn without returning a response. Restart the thread and try again."
    }
}

#[test]
fn only_a_blocked_credential_rename_changes_the_empty_reply_message() {
    let general =
        "Kimi Code ended the turn without returning a response. Restart the thread and try again.";
    assert!(
        empty_response_error(
            r"EPERM: operation not permitted, rename 'C:\Users\demo\.kimi-code\credentials\kimi-code.json.tmp' -> 'C:\Users\demo\.kimi-code\credentials\kimi-code.json'"
        )
        .contains("another process is using the credential file")
    );
    for stderr in [
        "",
        "EPERM: operation not permitted, rename 'notes.txt'",
        "rename kimi-code.json: no space left on device",
    ] {
        assert_eq!(empty_response_error(stderr), general, "{stderr}");
    }
}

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
        Regex::new(r"(?im)^task_id:\s*(\S+)").ok(),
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
        if update["sessionUpdate"] == "config_option_update" {
            offered_thought_levels(&mut update["configOptions"]);
            return true;
        }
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
        // The launch ended, its agent did not: the task's files say when.
        if receipt
            && update["status"] == "completed"
            && let Some(task) = RECEIPT[2].as_ref().and_then(|line| line.captures(&text))
            && session_follow::is_file_name(&task[1])
        {
            if !update["_meta"].is_object() {
                update["_meta"] = json!({});
            }
            update["_meta"][BACKGROUND_META] = json!(true);
            update["_meta"][TASK_META] = json!(&task[1]);
        }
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

/// Older managed aliases that have no tiers, whatever else they list.
const UNTIERED_MODELS: [&str; 2] = [
    "kimi-for-coding-highspeed",
    "kimi-code/kimi-for-coding-highspeed",
];

/// Kimi lists `on`, meaning "thinking, no tier chosen", beside real tiers, and
/// keeps the previous model's tier for a turn after a switch. The thread adopts
/// the current value as its effort, so only choices of this model may stay.
fn offered_thought_levels(options: &mut Value) {
    let Some(options) = options.as_array_mut() else {
        return;
    };
    let model = options
        .iter()
        .find(|option| option["category"] == "model" || option["id"] == "model")
        .and_then(|option| option["currentValue"].as_str());
    let legacy = model.is_some_and(|model| UNTIERED_MODELS.contains(&model));
    let Some(select) = options
        .iter_mut()
        .find(|option| option["category"] == "thought_level" || option["id"] == "thinking")
    else {
        return;
    };
    let Some(entries) = select["options"].as_array() else {
        return;
    };
    let levels: Vec<String> = entries
        .iter()
        .filter_map(|entry| entry["value"].as_str().map(str::to_owned))
        .collect();
    let has = |level: &str| levels.iter().any(|known| known == level);
    let tiers: Vec<&str> = levels
        .iter()
        .map(String::as_str)
        .filter(|level| *level != "on")
        .collect();
    let offered: Vec<&str> = if legacy && has("on") {
        vec!["on"]
    } else if tiers.len() > 1 {
        tiers
            .into_iter()
            .filter(|level| !legacy || *level != "off")
            .collect()
    } else if legacy {
        tiers
    } else if has("off") && has("on") {
        return;
    } else if has("on") {
        vec!["on"]
    } else {
        tiers
    };
    if offered.len() == levels.len() {
        return;
    }
    let kept = |value: &Value| value.as_str().is_none_or(|v| offered.contains(&v));
    let entries: Vec<Value> = entries
        .iter()
        .filter(|entry| kept(&entry["value"]))
        .cloned()
        .collect();
    let drop_current = !kept(&select["currentValue"]);
    select["options"] = Value::Array(entries);
    if drop_current && let Some(select) = select.as_object_mut() {
        select.remove("currentValue");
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

    #[test]
    fn a_live_thought_level_keeps_only_the_models_choices() {
        let shaped = |model: &str, levels: &[&str], current: &str| {
            let options: Vec<Value> = levels.iter().map(|v| json!({ "value": v })).collect();
            let mut update = json!({"sessionUpdate":"config_option_update", "configOptions":[
                {"id":"model","category":"model","currentValue":model},
                {"id":"thinking","category":"thought_level","currentValue":current,
                    "options":options},
            ]});
            assert!(Shape::default().update(&mut update));
            let select = &update["configOptions"][1];
            let offered: Vec<String> = select["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|entry| entry["value"].as_str().map(str::to_owned))
                .collect();
            (offered, select["currentValue"].as_str().map(str::to_owned))
        };
        assert_eq!(
            shaped("kimi-code/k3", &["low", "high", "max", "on"], "on"),
            (vec!["low".into(), "high".into(), "max".into()], None)
        );
        assert_eq!(
            shaped("kimi-code/k3", &["low", "high", "max", "on"], "high").1,
            Some("high".into())
        );
        assert_eq!(
            shaped(
                "kimi-code/kimi-for-coding-highspeed",
                &["off", "max", "on"],
                "max"
            ),
            (vec!["on".into()], None)
        );
        assert_eq!(
            shaped("external", &["off", "on"], "off"),
            (vec!["off".into(), "on".into()], Some("off".into()))
        );
        assert_eq!(
            shaped("external", &["low", "on"], "low"),
            (vec!["on".into()], None)
        );
    }
}
