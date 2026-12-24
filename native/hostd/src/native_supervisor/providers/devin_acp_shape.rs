//! Devin's `cognition.ai` fields in the shape the shared mapping reads: goals,
//! sub-agents, command exit codes and a few tool rows.

use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use poracode_supervisor::acp_client::{SessionUpdate, SessionUpdateKind};
use serde_json::{Value, json};

use super::acp_meta_tools::{
    ASIDE_META, BACKGROUND_META, EXIT_CODE_META, GOAL_META, NEW_MESSAGE_META, PARENT_CALL_META,
    TOOL_NAME_META,
};

const TOOL: &str = "cognition.ai/inferenceToolName";
const CONTEXT: &str = "cognition.ai/subagent_context";
const STARTED: &str = "cognition.ai/subagent_started";
const COMPLETED: &str = "cognition.ai/subagent_completed";
/// Marks a chunk Devin writes itself, such as the line between goal turns.
const DISPLAY: &str = "cognition.ai/displayMessage";
const NO_GOAL: [&str; 3] = ["No goal set.", "No goal to resume.", "No goal to clear."];
const MAX_URLS: usize = 20;
/// Marks a question whose choices also accept the user's own answer.
const ALLOW_OTHER: &str = "cognition.ai/allowOther";

/// Offers the custom answer on the one form Devin marks for it: a single
/// string field that lists choices. Every other form is left as sent.
pub(super) fn allow_other_answer(mut params: Value) -> Value {
    if params["mode"] != "form" || params["_meta"][ALLOW_OTHER] != true {
        return params;
    }
    if let Some(properties) = params["requestedSchema"]["properties"].as_object_mut()
        && properties.len() == 1
        && let Some(field) = properties.values_mut().next()
        && field["type"] == "string"
        && ["oneOf", "enum"]
            .iter()
            .any(|key| field[key].as_array().is_some_and(|list| !list.is_empty()))
    {
        field["allowCustom"] = json!(true);
    }
    params
}

/// The goal as last reported. Devin keeps it for the life of the process.
#[derive(Default)]
struct Goal {
    id: Option<String>,
    seen: Option<(String, String, u64, String)>,
    /// What `update_goal` said about a finished or blocked goal.
    outcome: Option<(String, String)>,
    time_used: f64,
    active_since: Option<f64>,
    empty: bool,
}

#[derive(Default)]
struct Launch {
    title: Option<String>,
    task: Option<String>,
    profile: Option<String>,
    background: bool,
    model: Option<String>,
    /// Which native agent runs it, once Devin says.
    bound: bool,
}

#[derive(Default)]
pub(super) struct Shape {
    goal: Goal,
    /// The last lead chunk was Devin's own line, which ends its message.
    after_display: bool,
    /// Sub-agent rows that are still running, by the call that launched them.
    launches: HashMap<String, Launch>,
    /// The launching call of each native agent.
    agents: HashMap<String, String>,
    finished: HashSet<String>,
    /// The last message of each text stream: whose it is, and whether it is
    /// reasoning.
    messages: HashMap<(Option<String>, bool), String>,
}

fn now_seconds() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |elapsed| elapsed.as_secs_f64())
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().filter(|text| !text.trim().is_empty())
}

/// The text of a call's content, when that is one block.
fn single_text(payload: &Value) -> Option<&str> {
    let [entry] = payload["content"].as_array()?.as_slice() else {
        return None;
    };
    (entry["type"] == "content" && entry["content"]["type"] == "text")
        .then(|| entry["content"]["text"].as_str())
        .flatten()
        .map(str::trim)
}

fn remove(payload: &mut Value, keys: &[&str]) {
    if let Some(payload) = payload.as_object_mut() {
        for key in keys {
            payload.remove(*key);
        }
    }
}

/// `12 lines`, what a finished read reports in place of the file.
fn is_line_count(text: &str) -> bool {
    let text = text.strip_suffix(" (truncated)").unwrap_or(text);
    let count = text
        .strip_suffix(" lines")
        .or_else(|| text.strip_suffix(" line"));
    count.is_some_and(|count| !count.is_empty() && count.bytes().all(|byte| byte.is_ascii_digit()))
}

fn mark_exit_code(payload: &mut Value) {
    let finished = matches!(payload["status"].as_str(), Some("completed" | "failed"));
    if !finished || payload["_meta"][TOOL] != "exec" {
        return;
    }
    let code = single_text(payload)
        .and_then(|text| text.strip_prefix("Exited with code "))
        .and_then(|code| code.parse::<i64>().ok());
    if let Some(code) = code {
        payload["_meta"][EXIT_CODE_META] = json!(code);
    }
}

fn normalize_tool(payload: &mut Value) {
    mark_exit_code(payload);
    let tool = payload["_meta"][TOOL].as_str().unwrap_or("").to_owned();
    let completed = payload["status"] == "completed";
    if tool == "read" && completed && single_text(payload).is_some_and(is_line_count) {
        remove(payload, &["content"]);
    }
    let located = payload["locations"]
        .as_array()
        .is_some_and(|all| all.iter().any(|location| text(location, "path").is_some()));
    if payload["sessionUpdate"] == "tool_call" && payload["kind"] == "read" && !located {
        let input = &payload["rawInput"];
        if let Some(path) = text(input, "path").or_else(|| text(input, "file_path")) {
            payload["locations"] = json!([{ "path": path }]);
        }
    }
    if tool == "ask_user_question" {
        payload["_meta"]["toolName"] = json!("ask_user_question");
    }
    let mcp = text(&payload["_meta"], "cognition.ai/toolName").filter(|name| {
        name.strip_prefix("mcp__").is_some_and(|rest| {
            !rest.starts_with('_') && rest.find("__").is_some_and(|at| at + 2 < rest.len())
        })
    });
    if let Some(name) = mcp.map(str::to_owned) {
        payload["_meta"][TOOL_NAME_META] = json!(name);
    }
    if tool == "web_search" && completed {
        let urls: Vec<String> = payload["_meta"]["cognition.ai/resultUrls"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|url| {
                url::Url::parse(url).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
            })
            .take(MAX_URLS)
            .map(str::to_owned)
            .collect();
        if !urls.is_empty() {
            let block = json!({
                "type": "content",
                "content": { "type": "text", "text": urls.join("\n") },
            });
            match payload["content"].as_array_mut() {
                Some(content) => content.push(block),
                None => payload["content"] = json!([block]),
            }
        }
    }
}

impl Goal {
    fn reset(&mut self) {
        *self = Self::default();
        self.empty = true;
    }

    fn snapshot(&mut self, goal: &Value) -> Option<Value> {
        let id = text(goal, "id")?.trim();
        let status = goal["status"].as_str().filter(|status| {
            matches!(
                *status,
                "running" | "paused" | "blocked" | "complete" | "cleared"
            )
        })?;
        let turns = goal["turns"].as_u64()?;
        let objective = goal["objective"].as_str()?.trim();
        if status != "cleared" && objective.is_empty() {
            return None;
        }
        if status == "running" {
            self.outcome = None;
        }
        let seen = (
            id.to_owned(),
            status.to_owned(),
            turns,
            objective.to_owned(),
        );
        if self.seen.as_ref() == Some(&seen) {
            return None;
        }
        if status == "cleared" {
            self.reset();
            self.seen = Some(seen);
            return Some(json!({ "action": "cleared", "availableActions": [] }));
        }
        self.seen = Some(seen);
        self.empty = false;
        let new = self.id.as_deref() != Some(id);
        if new {
            self.time_used = 0.0;
            self.active_since = None;
            self.outcome = None;
        }
        let now = now_seconds();
        if let Some(since) = self.active_since {
            self.time_used += (now - since).max(0.0);
        }
        self.active_since = (status == "running").then_some(now);
        self.id = Some(id.to_owned());
        let reason = self
            .outcome
            .as_ref()
            .filter(|(outcome, _)| outcome == status)
            .map_or("", |(_, summary)| summary);
        let (shown, actions) = match status {
            "running" => ("active", ["pause", "clear"].as_slice()),
            "complete" => ("complete", ["clear"].as_slice()),
            _ => ("paused", ["resume", "clear"].as_slice()),
        };
        Some(json!({
            "action": if new { "set" } else { "updated" },
            "objective": objective,
            "status": shown,
            "availableActions": actions,
            "iterations": turns,
            "lastReason": reason,
            "timeUsedSeconds": self.time_used,
            "updatedAt": now,
        }))
    }
}

impl Launch {
    fn arguments(&self) -> Value {
        let mut arguments = json!({ "_toolName": "task" });
        for (key, value) in [
            ("subagent_type", &self.profile),
            ("name", &self.title),
            ("description", &self.title),
            ("prompt", &self.task),
            ("model", &self.model),
        ] {
            if let Some(value) = value {
                arguments[key] = json!(value);
            }
        }
        if self.background {
            arguments["background"] = json!(true);
        }
        arguments
    }

    /// Whether `started` describes this launch.
    fn matches(&self, started: &Value) -> bool {
        let profile = self.profile.as_deref().map(|profile| {
            profile
                .to_ascii_lowercase()
                .trim_start_matches("subagent_")
                .to_owned()
        });
        !self.bound
            && self.title.as_deref() == started["title"].as_str()
            && self.task.as_deref() == started["task"].as_str()
            && self.background == (started["isBackground"] == true)
            && profile == started["profile"].as_str().map(str::to_ascii_lowercase)
    }
}

impl Shape {
    pub(super) fn turn_started(&mut self) {
        self.messages.clear();
    }

    /// A row does not outlive its turn, except a background sub-agent's, which
    /// `running` says is still open.
    pub(super) fn turn_ended(&mut self, running: impl Fn(&str) -> bool) {
        self.launches.retain(|call, _| running(call));
        self.agents
            .retain(|_, call| self.launches.contains_key(call));
        self.finished.clear();
    }

    /// Returns false for an update that has nothing to show.
    pub(super) fn update(&mut self, update: &mut SessionUpdate) -> bool {
        match &update.kind {
            SessionUpdateKind::ToolCall { .. } | SessionUpdateKind::ToolCallUpdate { .. } => {
                if !self.sub_agent(update) {
                    return false;
                }
                normalize_tool(&mut update.payload);
                if update.payload["_meta"][TOOL] == "update_goal" {
                    let input = &update.payload["rawInput"];
                    if let (Some(status @ ("blocked" | "complete")), Some(summary)) =
                        (input["status"].as_str(), text(input, "summary"))
                    {
                        self.goal.outcome = Some((status.to_owned(), summary.to_owned()));
                    }
                }
            }
            SessionUpdateKind::Other(kind) if kind == "session_info_update" => {
                let goal = &update.payload["_meta"]["cognition.ai/goal"];
                if let Some(goal) = self.goal.snapshot(goal) {
                    update.payload["_meta"][GOAL_META] = goal;
                }
            }
            SessionUpdateKind::AgentMessageChunk(_) => self.no_goal_reply(&mut update.payload),
            _ => {}
        }
        self.mark_new_message(update);
        let parent = update.payload["_meta"][CONTEXT]["parentAgentId"]
            .as_str()
            .and_then(|agent| self.agents.get(agent))
            .cloned();
        if let Some(parent) = parent {
            update.payload["_meta"][PARENT_CALL_META] = json!(parent);
        }
        true
    }

    /// Devin names the message a chunk belongs to. Two messages can follow each
    /// other with no call between them, as when it answers a steer.
    fn mark_new_message(&mut self, update: &mut SessionUpdate) {
        self.mark_display_message(update);
        let reasoning = match &update.kind {
            SessionUpdateKind::AgentMessageChunk(_) => false,
            SessionUpdateKind::AgentThoughtChunk(_) => true,
            _ => return,
        };
        let meta = &update.payload["_meta"];
        let Some(message) = text(meta, "cognition.ai/streamingMessageId").map(str::to_owned) else {
            return;
        };
        let agent = text(&meta[CONTEXT], "parentAgentId").map(str::to_owned);
        if self
            .messages
            .insert((agent, reasoning), message.clone())
            .is_some_and(|last| last != message)
        {
            update.payload["_meta"][NEW_MESSAGE_META] = json!(true);
        }
    }

    /// Devin's own line, and what follows it, are messages of their own: a
    /// goal's turns run inside one prompt.
    fn mark_display_message(&mut self, update: &mut SessionUpdate) {
        if !matches!(update.kind, SessionUpdateKind::AgentMessageChunk(_))
            || !update.payload["_meta"][CONTEXT].is_null()
        {
            return;
        }
        let display = update.payload["_meta"][DISPLAY] == true;
        if display || self.after_display {
            update.payload["_meta"][NEW_MESSAGE_META] = json!(true);
        }
        self.after_display = display;
    }

    /// A reply that there is no goal clears one left over from an earlier
    /// process.
    fn no_goal_reply(&mut self, payload: &mut Value) {
        let meta = &payload["_meta"];
        if !meta[CONTEXT].is_null() || meta["cognition.ai/instant"] != true || self.goal.empty {
            return;
        }
        let reply = payload["content"]["text"].as_str().unwrap_or("");
        if NO_GOAL.iter().any(|prefix| reply.starts_with(prefix)) {
            self.goal.reset();
            payload["_meta"][GOAL_META] = json!({ "action": "cleared", "availableActions": [] });
        }
    }

    /// Turns a launch and the agent's own reports into one row. Returns false
    /// for a report that changes nothing.
    fn sub_agent(&mut self, update: &mut SessionUpdate) -> bool {
        let meta = &update.payload["_meta"];
        if let Some(agent) = meta[STARTED]["agentId"].as_str() {
            return self.started(update, agent.to_owned());
        }
        if let Some(agent) = meta[COMPLETED]["agentId"].as_str() {
            let agent = agent.to_owned();
            return self.completed(update, &agent);
        }
        if meta[TOOL] != "run_subagent" {
            return true;
        }
        let Some(id) = update.payload["toolCallId"].as_str().map(str::to_owned) else {
            return true;
        };
        if self.finished.contains(&id) {
            return false;
        }
        let launch = self.launches.entry(id).or_default();
        let input = &update.payload["rawInput"];
        for (key, known) in [
            ("title", &mut launch.title),
            ("task", &mut launch.task),
            ("profile", &mut launch.profile),
        ] {
            if let Some(value) = text(input, key) {
                *known = Some(value.to_owned());
            }
        }
        launch.background |= input["is_background"] == true;
        update.payload["rawInput"] = launch.arguments();
        // Devin builds the call's title from input still streaming in.
        if let Some(title) = &launch.title {
            update.payload["title"] = json!(title);
        }
        if launch.background {
            update.payload["_meta"][ASIDE_META] = json!(true);
            // It is acknowledged while the agent works on.
            if update.payload["status"] == "completed" {
                remove(&mut update.payload, &["status", "content", "rawOutput"]);
            }
        }
        true
    }

    fn started(&mut self, update: &mut SessionUpdate, agent: String) -> bool {
        let started = update.payload["_meta"][STARTED].clone();
        let mut matching = self
            .launches
            .iter_mut()
            .filter(|(_, launch)| launch.matches(&started));
        // One agent's result must never go to another's row.
        let Some((id, launch)) = matching.next().filter(|_| matching.next().is_none()) else {
            return false;
        };
        launch.bound = true;
        if let Some(profile) = text(&started, "profile") {
            launch.profile = Some(profile.to_owned());
        }
        launch.model = text(&started, "model").map(str::to_owned);
        let id = id.clone();
        // Only a launch whose agent is known can report after the turn; any
        // other row ends with it.
        if launch.background {
            update.payload["_meta"][BACKGROUND_META] = json!(true);
            update.payload["_meta"][ASIDE_META] = json!(true);
        }
        update.payload["toolCallId"] = json!(id);
        update.payload["rawInput"] = launch.arguments();
        update.kind = SessionUpdateKind::ToolCallUpdate {
            tool_call_id: id.clone(),
        };
        self.agents.insert(agent, id);
        true
    }

    fn completed(&mut self, update: &mut SessionUpdate, agent: &str) -> bool {
        let Some(id) = self.agents.get(agent).cloned() else {
            return false;
        };
        // A foreground call closes with its own result.
        if !self
            .launches
            .get(&id)
            .is_some_and(|launch| launch.background)
            || !self.finished.insert(id.clone())
        {
            return false;
        }
        let report = update.payload["_meta"][COMPLETED].clone();
        update.payload = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": id,
            "status": if report["success"] == false { "failed" } else { "completed" },
        });
        if let Some(summary) = text(&report, "summary") {
            update.payload["rawOutput"] = json!(summary);
        }
        // Devin sends no reply with it, so the lead's text goes on.
        update.payload["_meta"][ASIDE_META] = json!(true);
        update.kind = SessionUpdateKind::ToolCallUpdate { tool_call_id: id };
        true
    }
}

/// Devin annotates `usage_update` with the input and output split of `used`.
/// A split that does not add up to it is dropped rather than published.
pub(super) fn split_occupancy(update: &Value, usage: &mut Value) {
    let count = |key: &str| super::usage::count(&update["_meta"][key]);
    let (Some(input), Some(output)) = (
        count("cognition.ai/inputTokens"),
        count("cognition.ai/outputTokens"),
    ) else {
        return;
    };
    if input.checked_add(output) != usage["usedTokens"].as_u64() {
        return;
    }
    let breakdown: Vec<Value> = [("input", "Input", input), ("output", "Output", output)]
        .into_iter()
        .filter(|(_, _, tokens)| *tokens > 0)
        .map(|(id, label, tokens)| json!({"id":id,"label":label,"tokens":tokens}))
        .collect();
    if !breakdown.is_empty() {
        usage["breakdown"] = json!(breakdown);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_usage_split_is_published_only_when_it_adds_up() {
        let split = |input: u64, output: u64| {
            let mut usage = json!({"usedTokens": 10, "maxTokens": 100});
            split_occupancy(
                &json!({"_meta": {
                    "cognition.ai/inputTokens": input,
                    "cognition.ai/outputTokens": output,
                }}),
                &mut usage,
            );
            usage["breakdown"].clone()
        };
        assert_eq!(
            split(7, 3),
            json!([
                {"id": "input", "label": "Input", "tokens": 7},
                {"id": "output", "label": "Output", "tokens": 3},
            ])
        );
        assert_eq!(split(10, 0).as_array().map(Vec::len), Some(1));
        assert_eq!(split(7, 4), Value::Null);
    }
}
