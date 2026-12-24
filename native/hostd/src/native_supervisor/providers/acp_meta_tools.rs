//! Calls and markers that are the agent's bookkeeping, shown as what they mean
//! rather than as tool rows.

use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde_json::Map;

use super::*;

/// A bullet or numbered line, with an optional checkbox.
static TASK_LINE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^\s*(?:[-*+]|\d+[.)])\s+(?:\[([ xX~>])\]\s+)?(.+?)\s*$").ok());

/// The steps of a plan sent as entries.
pub(super) fn listed_steps(entries: &[Value]) -> Vec<Value> {
    entries
        .iter()
        .map(|entry| {
            let status = match entry["status"].as_str() {
                Some("completed") => "completed",
                Some("in_progress") => "in_progress",
                _ => "pending",
            };
            json!({"step": entry["content"].as_str().unwrap_or_default(), "status": status})
        })
        .collect()
}

/// The steps of a plan sent as a markdown task list.
pub(super) fn markdown_steps(markdown: &str) -> Vec<Value> {
    let Some(pattern) = TASK_LINE.as_ref() else {
        return Vec::new();
    };
    markdown
        .lines()
        .filter_map(|line| {
            let found = pattern.captures(line)?;
            let status = match found.get(1).map(|mark| mark.as_str()) {
                Some("x" | "X") => "completed",
                Some("~" | ">") => "in_progress",
                _ => "pending",
            };
            let text = found[2].split_whitespace().collect::<Vec<_>>().join(" ");
            Some(json!({"step": text, "status": status}))
        })
        .collect()
}

/// Where a provider puts a goal change on an update for the shared mapping.
pub(super) const GOAL_META: &str = "poracodeGoal";

/// Where a provider names the call an update belongs under, when a sub-agent
/// reports its work as updates of its own.
pub(super) const PARENT_CALL_META: &str = "poracodeParentCall";

/// Set by a provider on a call whose work goes on after the turn and reports
/// later, so its row stays running.
pub(super) const BACKGROUND_META: &str = "poracodeBackground";

/// Where a provider reports, on any update, that a background call has ended or
/// has news: the fields of a `tool_call_update` for a row already shown. It is
/// ignored once the row is gone.
pub(super) const FINISH_CALL_META: &str = "poracodeFinishCall";

/// What a provider says about a sub-agent outside its call, merged into its
/// row: `progress` and `subAgentStatus`.
pub(super) const SUB_AGENT_META: &str = "poracodeSubAgent";

/// Set on text read from an agent's own files, which a stopped turn does not
/// mute.
pub(super) const FOLLOWED_META: &str = "poracodeFollowed";

/// Set by a provider on an update to a row already shown that is no step of the
/// reply, so the text being written goes on.
pub(super) const ASIDE_META: &str = "poracodeAside";

/// Set by a provider on a chunk that opens another message than the one its
/// text went into so far.
pub(super) const NEW_MESSAGE_META: &str = "poracodeNewMessage";

/// Where a provider names a call's tool when the title says something else.
pub(super) const TOOL_NAME_META: &str = "poracodeToolName";

/// Where a provider puts the exit code of a command call.
pub(super) const EXIT_CODE_META: &str = "poracodeExitCode";

/// Puts everything a sub-agent emits under the row of the call that runs it.
pub(super) struct NestedSink<'a> {
    pub(super) sink: &'a dyn ProviderEventSink,
    pub(super) parent: &'a str,
}

impl ProviderEventSink for NestedSink<'_> {
    fn on_runtime_event(&self, mut event: Value) {
        if event.get("parentItemId").is_none() {
            event["parentItemId"] = json!(self.parent);
        }
        self.sink.on_runtime_event(event);
    }
}

/// The goal card being maintained for the thread.
#[derive(Default)]
pub(super) struct AcpGoal {
    item_id: Option<String>,
    objective: Option<String>,
    status: Option<String>,
}

impl AcpGoal {
    /// Whether a goal is being shown.
    pub(super) fn is_open(&self) -> bool {
        self.item_id.is_some()
    }

    pub(super) fn status(&self) -> Option<&str> {
        self.status.as_deref()
    }
}

fn now_seconds() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |elapsed| elapsed.as_secs_f64())
}

/// The goal fields an update may set; anything else is dropped.
fn goal_payload(goal: &Value) -> Option<Map<String, Value>> {
    let one_of = |key: &str, values: &[&str]| {
        goal[key]
            .as_str()
            .filter(|value| values.contains(value))
            .map(|value| json!(value))
    };
    let mut payload = Map::new();
    let mut put = |key: &str, value: Option<Value>| {
        if let Some(value) = value {
            payload.insert(key.to_owned(), value);
        }
    };
    put(
        "action",
        one_of("action", &["set", "updated", "cleared", "viewed"]),
    );
    put(
        "status",
        one_of(
            "status",
            &[
                "active",
                "paused",
                "budget_limited",
                "complete",
                "failed",
                "cancelled",
            ],
        ),
    );
    for key in ["objective", "providerThreadId"] {
        put(
            key,
            goal[key]
                .as_str()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(|text| json!(text)),
        );
    }
    // Empty is meaningful: payloads merge, so it clears a stale reason.
    put(
        "lastReason",
        goal["lastReason"].as_str().map(|text| json!(text.trim())),
    );
    put(
        "availableActions",
        goal.get("availableActions")
            .filter(|actions| actions.is_array())
            .cloned(),
    );
    for key in [
        "tokenBudget",
        "tokensUsed",
        "timeUsedSeconds",
        "iterations",
        "updatedAt",
    ] {
        let value = &goal[key];
        let valid = value.as_f64().is_some_and(|number| number >= 0.0)
            || (key == "tokenBudget" && value.is_null() && goal.get(key).is_some());
        put(key, valid.then(|| value.clone()));
    }
    ["action", "status", "objective"]
        .iter()
        .any(|key| payload.contains_key(*key))
        .then_some(payload)
}

fn emit_goal(goal: &Value, mapper: &mut CanonicalTurnMapper, sink: &dyn ProviderEventSink) {
    let Some(mut payload) = goal_payload(goal) else {
        return;
    };
    let text = |payload: &Map<String, Value>, key: &str| {
        payload.get(key).and_then(Value::as_str).map(str::to_owned)
    };
    let action = text(&payload, "action");
    let cleared = action.as_deref() == Some("cleared");
    let known = &mut mapper.acp_goal;
    let existing = known
        .item_id
        .clone()
        .filter(|_| action.as_deref() != Some("set"));
    if !cleared
        && !payload.contains_key("objective")
        && let Some(objective) = &known.objective
    {
        payload.insert("objective".to_owned(), json!(objective));
    }
    let status = text(&payload, "status");
    if status.as_deref() == Some("active") {
        if existing.is_none() {
            payload.entry("timeUsedSeconds").or_insert(json!(0));
        }
        payload.entry("updatedAt").or_insert(json!(now_seconds()));
    }
    let started = existing.is_none();
    let item_id = existing.unwrap_or_else(|| format!("goal-{}", Uuid::new_v4()));
    let ended = cleared || matches!(status.as_deref(), Some("complete" | "failed" | "cancelled"));
    known.item_id = (!ended).then(|| item_id.clone());
    known.objective = (!cleared).then(|| text(&payload, "objective")).flatten();
    known.status = status;
    let mut event = json!({
        "type": if started { "item.started" } else { "item.updated" },
        "threadId": mapper.thread_id,
        "itemId": item_id,
        "payload": payload,
    });
    if started {
        event["itemType"] = json!("goal");
    }
    sink.on_runtime_event(event);
    sink.on_runtime_event(json!({
        "type": "item.completed",
        "threadId": mapper.thread_id,
        "itemId": item_id,
    }));
}

fn named(update: &Value, keys: &[&str], names: &[&str]) -> bool {
    keys.iter().any(|key| {
        update[*key]
            .as_str()
            .is_some_and(|text| names.contains(&text.trim().to_lowercase().as_str()))
    })
}

fn is_topic_change(update: &Value) -> bool {
    named(update, &["title", "kind"], &["update_topic"])
        || update["title"].as_str().is_some_and(|title| {
            let title = title.trim().to_lowercase();
            title.starts_with("update topic to:") || title.starts_with("update tactical intent:")
        })
}

fn todo_steps(input: &Value) -> Vec<Value> {
    input["todos"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|todo| todo.is_object())
        .map(|todo| {
            let step = ["content", "description"]
                .iter()
                .filter_map(|key| todo[*key].as_str())
                .map(str::trim)
                .find(|text| !text.is_empty())
                .unwrap_or("Task");
            let status = todo["status"]
                .as_str()
                .filter(|status| matches!(*status, "completed" | "in_progress"))
                .unwrap_or("pending");
            json!({ "step": step, "status": status })
        })
        .collect()
}

fn completion_note(input: &Value) -> Option<&str> {
    fn text(value: &Value) -> Option<&str> {
        value.as_str().filter(|text| !text.trim().is_empty())
    }
    text(input).or_else(|| {
        ["summary", "message", "body", "text", "description"]
            .iter()
            .find_map(|key| text(&input[*key]))
    })
}

/// Show a goal change carried by any update.
pub(super) fn goal_marker(
    update: &Value,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) -> bool {
    let goal = &update["_meta"][GOAL_META];
    if !goal.is_object() {
        return false;
    }
    emit_goal(goal, mapper, sink);
    true
}

/// Take over a tool call that is not work to show. Returns whether it did.
pub(super) fn tool_call(
    update: &Value,
    id: &str,
    mapper: &mut CanonicalTurnMapper,
    sink: &dyn ProviderEventSink,
) -> bool {
    if mapper.acp_todo_calls.contains_key(id)
        || named(
            update,
            &["title", "kind", "name"],
            &["todo_write", "todowrite"],
        )
    {
        let steps = todo_steps(&update["rawInput"]);
        let previous = mapper.acp_todo_calls.remove(id).unwrap_or_default();
        let changed = !steps.is_empty() && steps != previous;
        if changed {
            mapper.emit_plan_steps(sink, steps.clone());
        }
        // Kept for the turn: some agents send a finished call's frame again,
        // which would open a second card for a plan already closed.
        let kept = if changed { steps } else { previous };
        mapper.acp_todo_calls.insert(id.to_owned(), kept);
        return true;
    }
    if is_topic_change(update) {
        mapper.acp_hidden_tools.insert(id.to_owned());
        return true;
    }
    if named(update, &["title", "kind"], &["task_complete"]) {
        mapper.acp_hidden_tools.insert(id.to_owned());
        if let Some(note) = completion_note(&update["rawInput"]) {
            mapper.close_assistant(sink);
            mapper.close_reasoning(sink);
            super::acp::keeping_plan(mapper, |mapper| mapper.emit_text_delta(sink, note));
            mapper.close_assistant(sink);
        }
        return true;
    }
    false
}
