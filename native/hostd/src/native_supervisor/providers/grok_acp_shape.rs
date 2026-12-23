//! Grok's ACP shape: its goal reports, and sub-agents that run in sessions of
//! their own under the call that spawned them.

use std::collections::{HashMap, HashSet};

use poracode_supervisor::acp_client::{SessionUpdate, SessionUpdateKind};
use serde_json::{Map, Value, json};

use super::acp_meta_tools::{BACKGROUND_META, GOAL_META, PARENT_CALL_META};

const SPAWN_TOOL: &str = "spawn_subagent";

/// A spawn call and what is known about the agent it launched.
#[derive(Default)]
struct Spawn {
    input: Map<String, Value>,
    /// Not yet matched with the session it launched.
    pending: bool,
}

impl Spawn {
    fn background(&self) -> bool {
        self.input.get("background") == Some(&Value::Bool(true))
    }

    fn text(&self, key: &str) -> Option<&str> {
        self.input
            .get(key)
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
    }

    /// The arguments as a sub-agent launch.
    fn arguments(&self) -> Value {
        let mut input = self.input.clone();
        input.insert("_toolName".to_owned(), json!("task"));
        if self.text("subagent_type") == Some("general-purpose") {
            input.remove("subagent_type");
        }
        Value::Object(input)
    }
}

#[derive(Default)]
pub(super) struct Shape {
    parent_session: Option<String>,
    spawns: HashMap<String, Spawn>,
    /// Spawn call ids in the order they arrived.
    order: Vec<String>,
    /// Child session to the call it runs under.
    children: HashMap<String, String>,
    finished: HashSet<String>,
    /// Background task id to its call.
    tasks: HashMap<String, String>,
    goals: HashSet<String>,
    /// Arguments of the web searches still running, which later updates omit.
    searches: HashMap<String, Map<String, Value>>,
}

fn goal_of(payload: &Value, seen: &mut HashSet<String>) -> Option<Value> {
    let status = payload["status"].as_str()?;
    if status == "cleared" {
        return Some(json!({ "action": "cleared", "availableActions": [] }));
    }
    let id = payload["goal_id"].as_str().filter(|id| !id.is_empty())?;
    let objective = payload["objective"]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())?;
    let paused = matches!(
        status,
        "user_paused"
            | "back_off_paused"
            | "no_progress_paused"
            | "infra_paused"
            | "doom_loop_paused"
            | "blocked"
    );
    let actions: &[&str] = match status {
        "active" => &["pause", "clear"],
        _ if paused => &["resume", "clear"],
        _ => &["clear"],
    };
    let checks = ["classifier_runs_attempted", "total_verify_rounds"]
        .iter()
        .find_map(|key| payload[*key].as_u64())
        .unwrap_or(0);
    let mut goal = json!({
        "action": if seen.insert(id.to_owned()) { "set" } else { "updated" },
        "objective": objective,
        "iterations": checks,
        "availableActions": actions,
        "providerThreadId": id,
    });
    match status {
        "active" | "budget_limited" | "complete" => goal["status"] = json!(status),
        _ if paused => goal["status"] = json!("paused"),
        _ => {}
    }
    if let Some(budget) = payload.get("token_budget") {
        goal["tokenBudget"] = budget.clone();
    }
    if payload["tokens_used"].is_number() {
        goal["tokensUsed"] = payload["tokens_used"].clone();
    }
    if let Some(elapsed) = payload["elapsed_ms"].as_f64() {
        goal["timeUsedSeconds"] = json!(elapsed / 1000.0);
    }
    let reason = ["pause_message", "last_event_detail", "last_event"]
        .iter()
        .find_map(|key| payload[*key].as_str().filter(|text| !text.is_empty()));
    if let Some(reason) = reason {
        goal["lastReason"] = json!(reason);
    }
    Some(goal)
}

fn call_update(update: &mut SessionUpdate, id: &str, payload: Value) {
    let tool_call_id = id.to_owned();
    update.kind = if payload["sessionUpdate"] == "tool_call" {
        SessionUpdateKind::ToolCall { tool_call_id }
    } else {
        SessionUpdateKind::ToolCallUpdate { tool_call_id }
    };
    update.payload = payload;
}

impl Shape {
    /// Rewrite one session update. `false` drops it.
    pub(super) fn update(&mut self, update: &mut SessionUpdate) -> bool {
        match update.payload["sessionUpdate"].as_str().unwrap_or("") {
            "goal_updated" => {
                self.parent_session = Some(update.session_id.clone());
                let Some(goal) = goal_of(&update.payload, &mut self.goals) else {
                    return false;
                };
                update.payload["_meta"][GOAL_META] = goal;
                return true;
            }
            "subagent_spawned" => return self.spawned(update),
            "subagent_finished" => return self.finished_child(update),
            _ => {}
        }
        if let Some(call) = self.children.get(&update.session_id) {
            update.payload["_meta"][PARENT_CALL_META] = json!(call);
            return true;
        }
        let foreign = self
            .parent_session
            .as_ref()
            .is_some_and(|parent| *parent != update.session_id);
        if foreign || self.finished.contains(&update.session_id) {
            return false;
        }
        self.parent_session
            .get_or_insert_with(|| update.session_id.clone());
        self.tool_call(update)
    }

    /// Grok searches on its server: the opening call has a placeholder title and
    /// no query, and both arrive with the result. Returns whether this is one.
    fn web_search(&mut self, id: &str, payload: &mut Value) -> bool {
        let action = &payload["rawOutput"]["action"];
        let found = (action["type"] == "search").then(|| {
            let urls: Vec<Value> = action["sources"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|source| source["url"].as_str())
                .map(|url| json!({ "type": "text", "text": url }))
                .collect();
            (action["query"].as_str().map(str::to_owned), urls)
        });
        let input = payload["rawInput"].as_object().cloned().unwrap_or_default();
        let known = self.searches.contains_key(id);
        if !known && input.get("variant") != Some(&json!("WebSearch")) && found.is_none() {
            return false;
        }
        if !known || !input.is_empty() {
            self.searches.insert(id.to_owned(), input);
        }
        if let Some(title) = payload["title"].as_str() {
            let trimmed = title.trim_end_matches(|c: char| c == ':' || c.is_whitespace());
            if !trimmed.is_empty() && trimmed != title {
                payload["title"] = json!(trimmed);
            }
        }
        if let Some((query, urls)) = found {
            if let Some(query) = query {
                let mut input = self.searches.get(id).cloned().unwrap_or_default();
                input.insert("query".to_owned(), json!(query));
                payload["rawInput"] = Value::Object(input);
            }
            if !urls.is_empty() {
                payload["rawOutput"]["contents"] = Value::Array(urls);
            }
        }
        if matches!(payload["status"].as_str(), Some("completed" | "failed")) {
            self.searches.remove(id);
        }
        true
    }

    fn spawned(&mut self, update: &mut SessionUpdate) -> bool {
        let payload = &update.payload;
        let text = |key: &str| payload[key].as_str().filter(|text| !text.is_empty());
        self.parent_session = Some(
            text("parent_session_id")
                .unwrap_or(&update.session_id)
                .to_owned(),
        );
        let Some(child) = text("child_session_id").map(str::to_owned) else {
            return false;
        };
        let matches = |spawn: &Spawn| {
            text("description").is_none_or(|it| spawn.text("description") == Some(it))
                && text("subagent_type").is_none_or(|it| spawn.text("subagent_type") == Some(it))
        };
        let waiting = |id: &&String| self.spawns.get(*id).is_some_and(|spawn| spawn.pending);
        let known = self
            .order
            .iter()
            .filter(waiting)
            .find(|id| self.spawns.get(*id).is_some_and(matches))
            .or_else(|| self.order.iter().find(waiting))
            .cloned();
        let task = text("subagent_id").unwrap_or(&child).to_owned();
        let call = match &known {
            Some(call) => call.clone(),
            None => format!("grok-subagent-{child}"),
        };
        self.children.insert(child, call.clone());
        self.tasks.insert(task, call.clone());
        if known.is_some() {
            if let Some(spawn) = self.spawns.get_mut(&call) {
                spawn.pending = false;
            }
            return false;
        }
        // No spawn call was seen: the launch gets a row of its own.
        let mut spawn = Spawn::default();
        for key in ["subagent_type", "description", "model"] {
            if let Some(value) = text(key) {
                spawn.input.insert(key.to_owned(), json!(value));
            }
        }
        spawn.input.insert("background".to_owned(), json!(true));
        let row = json!({
            "_meta": { BACKGROUND_META: true },
            "sessionUpdate": "tool_call",
            "toolCallId": call,
            "title": spawn.text("description").unwrap_or(SPAWN_TOOL),
            "kind": "other",
            "status": "in_progress",
            "rawInput": spawn.arguments(),
        });
        self.spawns.insert(call.clone(), spawn);
        call_update(update, &call, row);
        true
    }

    fn finished_child(&mut self, update: &mut SessionUpdate) -> bool {
        let Some(child) = update.payload["child_session_id"].as_str() else {
            return false;
        };
        let Some(call) = self.children.get(child).cloned() else {
            return false;
        };
        // A foreground agent's own call reports its end.
        if !self.spawns.get(&call).is_some_and(Spawn::background) {
            return false;
        }
        self.children.remove(child);
        self.finished.insert(child.to_owned());
        let Some(spawn) = self.spawns.remove(&call) else {
            return false;
        };
        let failed = matches!(
            update.payload["status"].as_str(),
            Some("failed" | "cancelled")
        );
        let mut row = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": call,
            "title": spawn.text("description").unwrap_or(SPAWN_TOOL),
            "status": if failed { "failed" } else { "completed" },
            "rawInput": spawn.arguments(),
        });
        if let Some(output) = update.payload["output"].as_str() {
            row["rawOutput"] = json!(output);
        }
        call_update(update, &call, row);
        true
    }

    fn tool_call(&mut self, update: &mut SessionUpdate) -> bool {
        let payload = &mut update.payload;
        if !matches!(
            payload["sessionUpdate"].as_str(),
            Some("tool_call" | "tool_call_update")
        ) {
            return true;
        }
        let Some(id) = payload["toolCallId"].as_str().map(str::to_owned) else {
            return true;
        };
        if self.web_search(&id, payload) {
            return true;
        }
        // Waiting on a background agent repeats what its row shows.
        if let Some([task]) = payload["rawInput"]["task_ids"]
            .as_array()
            .map(Vec::as_slice)
            && task
                .as_str()
                .is_some_and(|task| self.tasks.contains_key(task))
        {
            return false;
        }
        let spawns = payload["_meta"]["x.ai/tool"]["name"] == SPAWN_TOOL
            || payload["title"] == SPAWN_TOOL
            || self.spawns.contains_key(&id);
        if !spawns {
            return true;
        }
        if !self.spawns.contains_key(&id) {
            self.order.push(id.clone());
        }
        let spawn = self.spawns.entry(id.clone()).or_insert_with(|| Spawn {
            pending: true,
            ..Spawn::default()
        });
        if let Some(input) = payload["rawInput"].as_object() {
            spawn.input.extend(input.clone());
        }
        payload["rawInput"] = spawn.arguments();
        if let Some(description) = spawn.text("description") {
            payload["title"] = json!(description);
        }
        let done = matches!(payload["status"].as_str(), Some("completed" | "failed"));
        if spawn.background() {
            payload["_meta"][BACKGROUND_META] = json!(true);
        }
        if done && spawn.background() {
            // Only the launch ended: the row runs until the agent reports.
            payload["status"] = json!("in_progress");
            if let Some(fields) = payload.as_object_mut() {
                fields.remove("content");
                fields.remove("rawOutput");
            }
        } else if done {
            self.spawns.remove(&id);
            self.order.retain(|call| *call != id);
            let ended: Vec<String> = self
                .children
                .iter()
                .filter(|(_, call)| **call == id)
                .map(|(child, _)| child.clone())
                .collect();
            for child in ended {
                self.children.remove(&child);
                self.finished.insert(child);
            }
        }
        true
    }
}
