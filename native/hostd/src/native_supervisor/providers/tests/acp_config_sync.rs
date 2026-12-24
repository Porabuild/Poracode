//! What an agent reports about its own settings reaches the thread config.

use serde_json::Map;

use super::super::acp_config_sync::{ConfigBindings, apply_mode, changed_controls};
use super::super::*;

fn config(value: Value) -> Map<String, Value> {
    value.as_object().cloned().expect("object")
}

#[test]
fn agent_modes_map_onto_plan_and_approval_policy() {
    let modes = ["default".to_owned(), "plan".to_owned()];
    let mut thread = config(json!({"mode":"plan", "approvalPolicy":"on-request"}));
    apply_mode(&mut thread, "default", &modes);
    assert_eq!(thread["mode"], "agent");
    assert_eq!(thread["approvalPolicy"], "default");
    apply_mode(&mut thread, "https://agent.example/modes#plan", &modes);
    assert_eq!(thread["mode"], "plan");
    apply_mode(&mut thread, "yolo", &modes);
    assert_eq!(thread["approvalPolicy"], "never");
    // The host is the one approving: the agent's ordinary mode changes nothing.
    let mut bypass = config(json!({"mode":"plan", "approvalPolicy":"bypassPermissions"}));
    apply_mode(&mut bypass, "default", &modes);
    assert_eq!(bypass["approvalPolicy"], "bypassPermissions");
}

#[test]
fn only_controls_the_agent_changed_are_applied() {
    let options = |model: &str, effort: &str| {
        json!([
            {"type":"select", "id":"model", "category":"model", "currentValue":model,
             "options":[{"value":"a"}, {"value":"b"}]},
            {"type":"select", "id":"effort", "category":"thought_level", "currentValue":effort,
             "options":[{"value":"low"}, {"value":"extra-high"}]},
        ])
    };
    let bindings = ConfigBindings {
        fast: None,
        model: Some(str::trim),
    };
    let change = changed_controls(
        Some(&options("a", "low")),
        Some(&options("a", "extra-high")),
        bindings,
    );
    let mut thread = config(json!({"model":"kept", "effort":"low"}));
    change(&mut thread, &[]);
    assert_eq!(thread, config(json!({"model":"kept", "effort":"xhigh"})));
}
