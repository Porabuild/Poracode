//! Qoder's ACP shape.

use serde_json::{Value, json};

use super::acp_meta_tools::GOAL_META;

/// Qoder projects its goal tool as an edit of a file named `file` whose only
/// argument is the goal status.
pub(super) fn goal_from_synthetic_edit(call: &mut Value) {
    let status = match call["rawInput"].as_object() {
        Some(input) if input.len() == 1 => input.get("status").and_then(Value::as_str),
        _ => None,
    };
    let Some(status @ ("active" | "paused" | "budget_limited" | "complete")) = status else {
        return;
    };
    if call["sessionUpdate"] != "tool_call"
        || call["title"] != "Edit file"
        || call["kind"] != "edit"
        || !call["locations"]
            .as_array()
            .is_some_and(|all| all.iter().any(|location| location["path"] == "file"))
    {
        return;
    }
    let goal = json!({ "action": "updated", "status": status });
    call["_meta"][GOAL_META] = goal;
}
