//! Antigravity's ACP quirks.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;

use serde_json::{Value, json};

use super::SessionUpdateKind;
use super::acp_steering::SteeringProfile;
use super::mcp_delivery::McpAssumption;

pub(super) fn hide_after_interrupt(kind: &SessionUpdateKind, cancelled: bool) -> bool {
    cancelled
        && matches!(
            kind,
            SessionUpdateKind::AgentMessageChunk(_) | SessionUpdateKind::AgentThoughtChunk(_)
        )
}

/// `agy` from 1.5 folds a second plain prompt into the running turn. An older
/// one refuses it, and the refused text becomes the next prompt.
pub(super) const STEERING: SteeringProfile = SteeringProfile {
    accepts_non_text: true,
    replies_in_new_message: false,
    offered: |init| {
        init.agent_info
            .as_ref()
            .is_some_and(|agent| agent.name == "Antigravity ACP Server")
    },
    wire: super::acp_steering::SteeringWire::Prompt(|| json!({})),
};

/// `agy` has no bypass mode, only this flag. It approves tool requests itself
/// and still applies the user's denylist and administrator review.
pub(super) const BYPASS_ARGS: &[&str] = &["--dangerously-skip-permissions"];

/// Every full-bypass policy launches without confirmations.
pub(super) fn launch_flags(policy: Option<&str>) -> &'static [&'static str] {
    if super::acp_modes::is_full_bypass_policy(policy) {
        BYPASS_ARGS
    } else {
        &[]
    }
}

/// Antigravity connects HTTP MCP servers without advertising it.
pub(super) const MCP: McpAssumption = McpAssumption {
    http: true,
    stdio_may_fail: false,
};

/// Normalize an Antigravity `session/request_permission` payload before the
/// shared approval card reads it: mirror PascalCase tool inputs (`CommandLine`,
/// `Path`, …) and surface `_meta.antigravity.autoReview` escalation reasons.
pub(super) fn normalize_permission(request: &mut Value) {
    if let Some(raw_input) = request
        .get_mut("toolCall")
        .and_then(|call| call.get_mut("rawInput"))
    {
        super::antigravity_acp_shape::mirror_arguments(raw_input);
    }
    if let Some(reason) = auto_review_reason(request) {
        request["_meta"]["decisionReason"] = json!(reason);
    }
}

fn auto_review_reason(request: &Value) -> Option<String> {
    let review = request
        .pointer("/_meta/antigravity/autoReview")
        .or_else(|| request.pointer("/toolCall/_meta/antigravity/autoReview"));
    if let Some(review) = review {
        if let Some(text) = review.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            return Some(text.to_owned());
        }
        for key in ["reason", "message", "summary", "explanation"] {
            if let Some(text) = review[key]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(text.to_owned());
            }
        }
        for key in ["trigger", "category", "decision"] {
            if let Some(text) = review[key]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(format!("Auto review escalated: {text}"));
            }
        }
    }
    if request
        .pointer("/toolCall/rawInput/BypassSandbox")
        .and_then(Value::as_bool)
        == Some(true)
    {
        return Some("Command requested execution outside the terminal sandbox.".to_owned());
    }
    None
}

static REBUILD_OR_NOT_FOUND: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)\bfailed to rebuild agent\b|\bsession not found\b").ok());
static NOT_ON_DISK: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)\bgemini_home\b|no session with this id exists").ok());
static SESSION: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?i)\bsession\b").ok());

/// `agy` defers the rebuild a model switch needs to the next prompt, and when
/// that fails it deletes the in-memory session while the process and the
/// conversation on disk live on. A conversation missing on disk cannot be
/// reopened and does not count.
pub(super) fn dropped_session(code: i64, message: &str, data: Option<&Value>) -> bool {
    const RESOURCE_NOT_FOUND: i64 = -32002;
    let details = ["details", "detail", "message", "uri", "reason"]
        .iter()
        .filter_map(|key| data?[*key].as_str());
    let text = std::iter::once(message)
        .chain(details)
        .collect::<Vec<_>>()
        .join(" ");
    let matches = |pattern: &LazyLock<Option<Regex>>| {
        pattern
            .as_ref()
            .is_some_and(|pattern| pattern.is_match(&text))
    };
    !matches(&NOT_ON_DISK)
        && (matches(&REBUILD_OR_NOT_FOUND) || (code == RESOURCE_NOT_FOUND && matches(&SESSION)))
}

/// Show `agy`'s `update_steps` tool as a todo list.
#[derive(Default)]
pub(super) struct PlanSteps {
    /// Calls still running: later updates may carry neither name nor title.
    calls: HashSet<String>,
}

impl PlanSteps {
    pub(super) fn update(&mut self, update: &mut Value) -> bool {
        if !matches!(
            update["sessionUpdate"].as_str(),
            Some("tool_call" | "tool_call_update")
        ) {
            return true;
        }
        let Some(id) = update["toolCallId"].as_str().map(str::to_owned) else {
            return true;
        };
        let named = |key: &str, names: &[&str]| {
            update[key]
                .as_str()
                .is_some_and(|text| names.contains(&text.trim().to_ascii_lowercase().as_str()))
        };
        let titles = [
            "update_steps",
            "run update_steps",
            "run update_steps?",
            "running update_steps",
        ];
        if !self.calls.contains(&id)
            && !named("name", &["update_steps"])
            && !named("title", &titles)
        {
            return true;
        }
        if matches!(update["status"].as_str(), Some("completed" | "failed")) {
            self.calls.remove(&id);
        } else {
            self.calls.insert(id);
        }
        let todos = todos(&update["rawInput"]["steps"]);
        update["title"] = json!("todo_write");
        update["rawInput"] = json!({ "todos": todos });
        true
    }
}

/// The step list, which some versions send as JSON text.
fn todos(steps: &Value) -> Vec<Value> {
    let parsed = steps
        .as_str()
        .and_then(|text| serde_json::from_str::<Value>(text).ok());
    parsed
        .as_ref()
        .unwrap_or(steps)
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|step| {
            let content = ["title", "content", "step"]
                .iter()
                .filter_map(|key| step[*key].as_str())
                .map(str::trim)
                .find(|text| !text.is_empty())?;
            let status = step["status"]
                .as_str()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let status = match status.as_str() {
                "done" | "completed" | "skipped" => "completed",
                "in_progress" | "in-progress" | "inprogress" => "in_progress",
                _ => "pending",
            };
            Some(json!({ "content": content, "status": status }))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_step_list_reads_as_a_todo_list_across_its_updates() {
        let mut steps = PlanSteps::default();
        let mut start = json!({"sessionUpdate":"tool_call", "toolCallId":"a",
            "title":"Run update_steps",
            "rawInput":{"steps":r#"[{"title":"Build","status":"done"},{"title":""}]"#}});
        steps.update(&mut start);
        assert_eq!(start["title"], "todo_write");
        assert_eq!(
            start["rawInput"]["todos"],
            json!([{"content":"Build", "status":"completed"}])
        );
        let mut end =
            json!({"sessionUpdate":"tool_call_update", "toolCallId":"a", "status":"completed"});
        steps.update(&mut end);
        assert_eq!(end["title"], "todo_write");
        let mut other = json!({"sessionUpdate":"tool_call", "toolCallId":"b", "title":"Run ls"});
        steps.update(&mut other);
        assert_eq!(other["title"], "Run ls");
    }

    #[test]
    fn only_a_session_dropped_from_memory_is_reopened() {
        let rebuild = json!({"details": "Failed to rebuild agent: received 1000 (OK)"});
        assert!(dropped_session(-32603, "Internal error", Some(&rebuild)));
        assert!(dropped_session(-32603, "Session not found", None));
        let resource = json!({"uri": "session abc"});
        assert!(dropped_session(
            -32002,
            "Resource not found",
            Some(&resource)
        ));
        let missing = "Session not found in the current GEMINI_HOME";
        assert!(!dropped_session(-32002, missing, None));
        assert!(!dropped_session(-32002, "Resource not found: file", None));
        assert!(!dropped_session(-32603, "Internal error", None));
    }

    #[test]
    fn permission_normalization_mirrors_command_line_and_auto_review_reason() {
        let mut request = json!({
            "sessionId": "s1",
            "toolCall": {
                "toolCallId": "c1",
                "kind": "execute",
                "title": "git push origin main",
                "rawInput": {
                    "CommandLine": "git push origin main",
                    "BypassSandbox": true
                }
            },
            "options": [
                { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
                { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
            ],
            "_meta": {
                "antigravity": {
                    "autoReview": {
                        "reason": "Pushing to a remote repository is irreversible."
                    }
                }
            }
        });
        normalize_permission(&mut request);
        let (kind, payload) = super::super::acp_permissions::approval(&request, None);
        assert_eq!(kind, "command_execution_approval");
        assert_eq!(
            payload["details"]["input"]["command"],
            "git push origin main"
        );
        assert_eq!(
            payload["details"]["decisionReason"],
            "Pushing to a remote repository is irreversible."
        );

        let mut bypass_only = json!({
            "toolCall": {
                "kind": "execute",
                "title": "gh pr list",
                "rawInput": {
                    "CommandLine": "gh pr list",
                    "BypassSandbox": true
                }
            },
            "options": [{ "optionId": "allow", "name": "Allow", "kind": "allow_once" }]
        });
        normalize_permission(&mut bypass_only);
        let (_, payload) = super::super::acp_permissions::approval(&bypass_only, None);
        assert_eq!(payload["details"]["input"]["command"], "gh pr list");
        assert_eq!(
            payload["details"]["decisionReason"],
            "Command requested execution outside the terminal sandbox."
        );

        let mut trigger_only = json!({
            "toolCall": {
                "kind": "execute",
                "title": "rm -rf build",
                "rawInput": { "CommandLine": "rm -rf build" },
                "_meta": { "antigravity": { "autoReview": { "trigger": "outside_sandbox" } } }
            },
            "options": [{ "optionId": "allow", "name": "Allow", "kind": "allow_once" }]
        });
        normalize_permission(&mut trigger_only);
        let (_, payload) = super::super::acp_permissions::approval(&trigger_only, None);
        assert_eq!(
            payload["details"]["decisionReason"],
            "Auto review escalated: outside_sandbox"
        );
    }
}
