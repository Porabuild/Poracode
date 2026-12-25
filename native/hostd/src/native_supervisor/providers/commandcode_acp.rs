//! How Command Code's ACP agent differs from the standard.

use std::collections::HashMap;

use poracode_supervisor::acp_client::{SessionUpdate, SessionUpdateKind};
use serde_json::{Value, json};

use super::ProviderEventSink;
use super::acp_modes::{ModeProfile, Posture, has_native, offered};
use super::acp_profiles::UpdateReader;
use super::canonical_mapper::CanonicalTurnMapper;

/// Command Code reads files only inside its working folder.
pub(super) const WORKSPACE_LOCAL_ATTACHMENTS: bool = true;

/// Command Code answers a rejected key with an internal error whose data names
/// the HTTP status.
pub(super) fn rejected_sign_in(_: &str, data: Option<&Value>) -> Option<bool> {
    (data?["status"] == 401).then_some(true)
}

fn mode(posture: &Posture<'_>, available: &[String]) -> Option<String> {
    let wanted = match posture.policy {
        _ if posture.plan => "plan",
        Some("auto_edit") => "auto-accept",
        Some("never" | "yolo") => "bypass",
        Some(policy) => policy,
        None => "default",
    };
    offered(available, &[wanted])
}

pub(super) const MODES: ModeProfile = ModeProfile {
    resolve: mode,
    host_approves: |posture, available| {
        posture.is_full_bypass()
            && mode(posture, available).is_none()
            && !has_native(posture, available)
    },
};

/// Command Code reports a sub-agent's work only as `tool(input)` lines on its
/// `agent` call, with no child calls. Each line becomes a step of that row.
#[derive(Default)]
pub(super) struct SubAgentSteps {
    /// Running `agent` calls by tool call id.
    agents: HashMap<String, SubAgent>,
}

struct SubAgent {
    row: Value,
    steps: u32,
}

impl UpdateReader for SubAgentSteps {
    fn read(
        &mut self,
        update: &SessionUpdate,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) -> bool {
        let (id, started) = match &update.kind {
            SessionUpdateKind::ToolCall { tool_call_id } => (tool_call_id, true),
            SessionUpdateKind::ToolCallUpdate { tool_call_id } => (tool_call_id, false),
            _ => return false,
        };
        let payload = &update.payload;
        if started && !self.agents.contains_key(id) {
            let Some(row) = agent_row(payload) else {
                return false;
            };
            self.agents.insert(id.clone(), SubAgent { row, steps: 0 });
        }
        let Some(agent) = self.agents.get_mut(id) else {
            return false;
        };
        let finished = match payload["status"].as_str() {
            Some("completed") => Some("success"),
            Some("failed") => Some("error"),
            _ => None,
        };
        if let Some(status) = finished {
            agent.row["status"] = json!(status);
            let result = [&payload["rawOutput"], &payload["content"]]
                .into_iter()
                .find(|result| !result.is_null());
            if let Some(result) = result {
                agent.row["result"] = result.clone();
            }
            mapper.emit_item(sink, id, None, "tool_call", agent.row.clone(), true);
            self.agents.remove(id);
            return true;
        }
        if !started {
            let Some((line, tool)) = step_line(payload) else {
                return false;
            };
            agent.steps += 1;
            mapper.emit_child_tool(sink, id, line);
            let progress = &mut agent.row["progress"];
            progress["description"] = json!(line);
            progress["summary"] = json!(line);
            progress["lastToolName"] = json!(tool);
            progress["toolUses"] = json!(agent.steps);
        }
        mapper.emit_item(sink, id, None, "tool_call", agent.row.clone(), false);
        true
    }
}

/// The row of a native `agent` call. It runs the bundled general agent when it
/// names no subtype, so nothing in its input says it is one.
fn agent_row(call: &Value) -> Option<Value> {
    let title = call["title"].as_str()?;
    if !title.eq_ignore_ascii_case("agent") {
        return None;
    }
    let mut args = call["rawInput"].as_object()?.clone();
    args.insert("_toolName".to_owned(), json!("task"));
    let mut row = json!({
        "name":title, "title":title, "kind":call["kind"], "status":"running",
        "isSubAgent":true,
    });
    if let Some(model) = args.get("model").and_then(Value::as_str) {
        row["progress"] = json!({"model":model});
    }
    row["args"] = Value::Object(args);
    Some(row)
}

/// A progress update: one text block reading `tool(input)`.
fn step_line(update: &Value) -> Option<(&str, &str)> {
    if !update["status"].is_null() {
        return None;
    }
    let [block] = update["content"].as_array()?.as_slice() else {
        return None;
    };
    if block["type"] != "content" || block["content"]["type"] != "text" {
        return None;
    }
    let line = block["content"]["text"].as_str()?;
    let (tool, input) = line.split_once('(')?;
    let named = !tool.is_empty()
        && tool
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
    (named && input.ends_with(')')).then_some((line, tool))
}

/// Command Code asks one question at a time as a permission request whose
/// choices are plain strings in `rawInput`. Name it as a question, keeping the
/// option ids so the answer returns to the same choice.
pub(super) fn question_from_input(request: &mut Value) {
    let options = request["options"].as_array().map_or(0, Vec::len);
    let ids_match = request["options"].as_array().is_some_and(|all| {
        all.iter()
            .enumerate()
            .all(|(index, option)| option["optionId"] == format!("option_{index}").as_str())
    });
    let call = &request["toolCall"];
    let input = &call["rawInput"];
    let labels = input["options"]
        .as_array()
        .filter(|labels| labels.len() == options && labels.iter().all(Value::is_string));
    let Some(question) = input["question"]
        .as_str()
        .filter(|question| !question.trim().is_empty())
    else {
        return;
    };
    if call["kind"] != "other" || labels.is_none() || !ids_match {
        return;
    }
    let text = call["title"]
        .as_str()
        .filter(|title| !title.is_empty())
        .unwrap_or(question)
        .to_owned();
    request["toolCall"]["title"] = json!("AskUserQuestion");
    request["toolCall"]["content"] =
        json!([{ "type": "content", "content": { "type": "text", "text": text } }]);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_question_in_the_arguments_becomes_a_question() {
        let request = json!({
            "toolCall": { "kind": "other", "title": "Which one?",
                "rawInput": { "question": "Which one?", "options": ["A", "B"] } },
            "options": [
                { "optionId": "option_0", "name": "A" },
                { "optionId": "option_1", "name": "B" }
            ]
        });
        let mut normalized = request.clone();
        question_from_input(&mut normalized);
        assert_eq!(normalized["toolCall"]["title"], "AskUserQuestion");
        assert_eq!(
            normalized["toolCall"]["content"][0]["content"]["text"],
            "Which one?"
        );
        // Anything else is still an approval.
        let mut approval = request.clone();
        approval["options"][0]["optionId"] = json!("allow");
        let before = approval.clone();
        question_from_input(&mut approval);
        assert_eq!(approval, before);
    }
}
