//! Qwen Code's ACP shape: it names goals and sub-agents in `_meta`.

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde_json::{Map, Value, json};

use super::acp_meta_tools::{BACKGROUND_META, FINISH_CALL_META, GOAL_META, PARENT_CALL_META};

/// Launch arguments of the agent calls still running, by call id.
#[derive(Default)]
pub(super) struct Shape {
    agents: HashMap<String, Map<String, Value>>,
    /// The running goal and when it was set, for showing it paused.
    goal: Option<(String, f64)>,
    /// The launching call of each background task.
    tasks: HashMap<String, String>,
    /// A task whose messages are arriving, and what it said to the user. The
    /// empty chunk that follows them ends it.
    reporting: Option<(String, Option<String>)>,
}

/// The id a launch names its background task by; Qwen 0.21 renamed the field.
static TASK_ID: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)\b(?:agentId|task_id):\s*([^\s(]+)").ok());

fn launched_task(content: &Value) -> Option<String> {
    content.as_array()?.iter().find_map(|entry| {
        let text = entry["content"]["text"].as_str()?;
        Some(TASK_ID.as_ref()?.captures(text)?[1].to_owned())
    })
}

fn now_seconds() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |elapsed| elapsed.as_secs_f64())
}

fn goal_of(meta: &Value) -> Option<Value> {
    let goal = meta
        .get("goalStatus")
        .or_else(|| meta.get("goalTerminal"))?;
    let kind = goal["kind"].as_str()?.to_ascii_lowercase();
    let objective = goal["condition"]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())?;
    let action = match kind.as_str() {
        "set" => "set",
        "cleared" => "cleared",
        _ => "updated",
    };
    let mut payload = json!({ "action": action, "objective": objective });
    let status = match kind.as_str() {
        "set" | "checking" => Some("active"),
        "achieved" => Some("complete"),
        "failed" => Some("failed"),
        "aborted" => Some("cancelled"),
        _ => None,
    };
    if let Some(status) = status {
        payload["status"] = json!(status);
    }
    if let Some(millis) = goal["durationMs"].as_f64() {
        payload["timeUsedSeconds"] = json!(millis / 1000.0);
    }
    if goal["iterations"].is_u64() {
        payload["iterations"] = goal["iterations"].clone();
    }
    let reason = goal["lastReason"]
        .as_str()
        .or_else(|| goal["systemMessage"].as_str());
    if let Some(reason) = reason {
        payload["lastReason"] = json!(reason.trim());
    }
    if let Some(set_at) = goal["setAt"].as_f64() {
        // Some versions count milliseconds.
        let seconds = if set_at > 1e12 {
            set_at / 1000.0
        } else {
            set_at
        };
        payload["updatedAt"] = json!(seconds);
    }
    Some(payload)
}

impl Shape {
    pub(super) fn update(&mut self, update: &mut Value) -> bool {
        if let Some(goal) = goal_of(&update["_meta"]) {
            let over = goal["action"] == "cleared"
                || matches!(
                    goal["status"].as_str(),
                    Some("complete" | "failed" | "cancelled")
                );
            let started = match &self.goal {
                Some((_, started)) if goal["action"] != "set" => *started,
                _ => goal["updatedAt"].as_f64().unwrap_or_else(|| {
                    now_seconds() - goal["timeUsedSeconds"].as_f64().unwrap_or(0.0)
                }),
            };
            self.goal = goal["objective"]
                .as_str()
                .filter(|_| !over)
                .map(|objective| (objective.to_owned(), started));
            update["_meta"][GOAL_META] = goal;
            return true;
        }
        self.paused_goal(update);
        self.finished_task(update);
        self.report_end(update);
        if let Some(parent) = update["_meta"]["parentToolCallId"].as_str() {
            let parent = parent.to_owned();
            update["_meta"][PARENT_CALL_META] = json!(parent);
        }
        if matches!(
            update["sessionUpdate"].as_str(),
            Some("tool_call" | "tool_call_update")
        ) {
            self.agent_call(update);
        }
        true
    }

    /// The goal as paused, if one is running.
    fn paused(&self) -> Option<Value> {
        let (objective, started) = self.goal.as_ref()?;
        let now = now_seconds();
        Some(json!({
            "action": "updated", "objective": objective, "status": "paused",
            "timeUsedSeconds": (now - started).max(0.0), "updatedAt": now,
        }))
    }

    /// The goal as paused once no background task is left to drive it.
    pub(super) fn paused_when_idle(&self) -> Option<Value> {
        self.paused().filter(|_| self.tasks.is_empty())
    }

    /// Qwen only says in prose that it stopped driving the goal.
    fn paused_goal(&self, update: &mut Value) {
        let paused = update["sessionUpdate"] == "agent_message_chunk"
            && update["content"]["text"].as_str().is_some_and(|text| {
                text.to_ascii_lowercase()
                    .contains("automatic /goal loop paused")
            });
        if paused && let Some(goal) = self.paused() {
            update["_meta"][GOAL_META] = goal;
        }
    }

    /// Ends the row of a background call, and pauses the goal after the last.
    fn finish_task(&self, update: &mut Value, finish: Value) {
        update["_meta"][FINISH_CALL_META] = finish;
        if let Some(goal) = self.paused_when_idle() {
            update["_meta"][GOAL_META] = goal;
        }
    }

    /// A background task's end is reported on the messages about it, never on
    /// the call that launched it.
    fn finished_task(&mut self, update: &mut Value) {
        let task = &update["_meta"]["backgroundTask"];
        let said = (update["_meta"]["source"] == "background_notification_response")
            .then(|| update["content"]["text"].as_str())
            .flatten()
            .filter(|text| !text.is_empty());
        let status = match task["status"]
            .as_str()
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("completed" | "paused") => "completed",
            Some("failed" | "cancelled" | "canceled") => "failed",
            _ => {
                // Still to be ended, by the boundary after its messages.
                if let Some(task) = task["taskId"]
                    .as_str()
                    .filter(|task| self.tasks.contains_key(*task))
                {
                    let said = said.map(str::to_owned).or_else(|| {
                        self.reporting
                            .take()
                            .filter(|(held, _)| held == task)
                            .and_then(|(_, said)| said)
                    });
                    self.reporting = Some((task.to_owned(), said));
                }
                return;
            }
        };
        let Some(task) = task["taskId"].as_str() else {
            return;
        };
        self.reporting.take_if(|(held, _)| held == task);
        let Some(call) = self.tasks.remove(task) else {
            return;
        };
        let mut finish = json!({ "toolCallId": call, "status": status });
        if let Some(reply) = said {
            finish["rawOutput"] = json!(reply);
        }
        self.finish_task(update, finish);
    }

    /// An empty chunk closes the messages of a task that reported no status.
    fn report_end(&mut self, update: &mut Value) {
        let boundary = update["sessionUpdate"] == "agent_message_chunk"
            && update["content"]["text"] == ""
            && update["_meta"]["backgroundTask"].is_null();
        if !boundary {
            return;
        }
        let Some((task, said)) = self.reporting.take() else {
            return;
        };
        let Some(call) = self.tasks.remove(&task) else {
            return;
        };
        let mut finish = json!({ "toolCallId": call, "status": "completed" });
        if let Some(reply) = said {
            finish["rawOutput"] = json!(reply);
        }
        self.finish_task(update, finish);
    }

    pub(super) fn has_tasks(&self) -> bool {
        !self.tasks.is_empty()
    }

    /// The call a task listed by the agent runs under.
    pub(super) fn task_call(&self, task: &str, tool_use: Option<&str>) -> Option<String> {
        self.tasks.get(task).cloned().or_else(|| {
            tool_use
                .filter(|call| self.agents.contains_key(*call))
                .map(str::to_owned)
        })
    }

    /// Stops waiting for a task that is being ended.
    pub(super) fn forget_task(&mut self, task: &str) {
        self.tasks.remove(task);
        self.reporting.take_if(|(held, _)| held == task);
    }

    fn agent_call(&mut self, update: &mut Value) {
        let Some(id) = update["toolCallId"].as_str().map(str::to_owned) else {
            return;
        };
        let agent = update["_meta"]["toolName"]
            .as_str()
            .is_some_and(|name| name.eq_ignore_ascii_case("agent"));
        if !agent && !self.agents.contains_key(&id) {
            return;
        }
        let mut input = self.agents.remove(&id).unwrap_or_default();
        if let Some(sent) = update["rawInput"].as_object() {
            input.extend(sent.clone());
        }
        let output = &update["rawOutput"];
        for (from, to) in [
            ("subagentName", "subagent_type"),
            ("taskDescription", "description"),
            ("taskPrompt", "prompt"),
        ] {
            if let Some(value) = output[from].as_str() {
                input.insert(to.to_owned(), json!(value));
            }
        }
        let background = output["status"] == "background";
        let result = output["result"].as_str().map(str::to_owned);
        input.insert("_toolName".to_owned(), json!("task"));
        update["rawInput"] = Value::Object(input.clone());
        if let Some(result) = result {
            update["rawOutput"] = json!(result);
        }
        if background {
            // Only the launch ended: the row runs until the task reports.
            if let Some(task) = launched_task(&update["content"]) {
                self.tasks.insert(task, id.clone());
                update["_meta"][BACKGROUND_META] = json!(true);
            }
            update["status"] = json!("in_progress");
            if let Some(fields) = update.as_object_mut() {
                fields.remove("content");
                fields.remove("rawOutput");
            }
        }
        if background || !matches!(update["status"].as_str(), Some("completed" | "failed")) {
            self.agents.insert(id, input);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stopped_goal_loop_shows_the_goal_paused() {
        let mut shape = Shape::default();
        let notice = || {
            json!({"sessionUpdate":"agent_message_chunk",
                "content":{"type":"text", "text":"Automatic /goal loop paused: too many turns."}})
        };
        let mut before = notice();
        shape.update(&mut before);
        assert!(before["_meta"][GOAL_META].is_null());

        shape.update(&mut json!({"sessionUpdate":"agent_message_chunk",
            "_meta":{"goalStatus":{"kind":"set", "condition":"Ship"}}}));
        let mut paused = notice();
        shape.update(&mut paused);
        assert_eq!(paused["_meta"][GOAL_META]["status"], "paused");
        assert_eq!(paused["_meta"][GOAL_META]["objective"], "Ship");
    }

    #[test]
    fn agent_calls_goals_and_child_updates_are_named_for_the_shared_mapping() {
        let mut shape = Shape::default();
        let mut launch = json!({"sessionUpdate":"tool_call", "toolCallId":"a",
            "_meta":{"toolName":"Agent"}, "rawInput":{"prompt":"Look"}});
        shape.update(&mut launch);
        assert_eq!(launch["rawInput"]["_toolName"], "task");
        let mut end = json!({"sessionUpdate":"tool_call_update", "toolCallId":"a",
            "status":"completed", "rawOutput":{"subagentName":"scout", "result":"Found"}});
        shape.update(&mut end);
        assert_eq!(end["rawInput"]["subagent_type"], "scout");
        assert_eq!(end["rawInput"]["prompt"], "Look");
        assert_eq!(end["rawOutput"], "Found");

        let mut child = json!({"sessionUpdate":"agent_message_chunk",
            "_meta":{"parentToolCallId":"a"}});
        shape.update(&mut child);
        assert_eq!(child["_meta"][PARENT_CALL_META], "a");
        let mut goal = json!({"sessionUpdate":"agent_message_chunk",
            "_meta":{"goalStatus":{"kind":"achieved", "condition":"Ship"}}});
        shape.update(&mut goal);
        assert_eq!(goal["_meta"][GOAL_META]["status"], "complete");
    }
}
