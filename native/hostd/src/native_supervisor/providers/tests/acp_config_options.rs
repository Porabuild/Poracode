//! The advertised session controls are described and tagged for the composer.

use super::super::acp_config_options::inventory;
use super::super::*;

fn select(id: &str, category: &str, values: &[&str]) -> Value {
    let rows: Vec<Value> = values.iter().map(|v| json!({"value": v})).collect();
    json!({"type":"select", "id":id, "category":category, "currentValue":values[0], "options":rows})
}

#[test]
fn advertised_controls_are_described_with_their_composer_roles() {
    let options = json!([
        {"type":"select", "id":"model", "name":"Model", "category":"model", "currentValue":"a",
         "options":[{"group":"fast", "name":"Fast", "options":[{"value":"a", "name":"A"}]}]},
        select("think", "thought_level", &["true", "false"]),
        select("reasoning_effort", "model", &["low", "high"]),
        select("mode", "mode", &["ask", "code"]),
        select("speed", "model_config", &["true", "false"]),
        select("window", "model_config", &["200k", "1m"]),
        {"type":"boolean", "id":"web", "currentValue":true},
        {"type":"slider", "id":"heat"},
        "junk",
    ]);
    let listed = inventory(Some(&options), None).expect("inventory");
    let roles: Vec<(&str, &str, Option<&str>)> = listed
        .as_array()
        .expect("list")
        .iter()
        .map(|o| {
            (
                o["id"].as_str().unwrap_or(""),
                o["type"].as_str().unwrap_or(""),
                o["role"].as_str(),
            )
        })
        .collect();
    assert_eq!(
        roles,
        [
            ("model", "select", Some("model")),
            ("think", "select", Some("thinking")),
            ("reasoning_effort", "select", Some("effort")),
            ("mode", "select", Some("mode")),
            ("speed", "select", Some("fast")),
            ("window", "select", Some("context")),
            ("web", "boolean", None),
            ("heat", "unsupported", None),
        ]
    );
    assert_eq!(
        listed[0]["values"],
        json!([{"value":"a", "name":"A", "group":"fast"}])
    );
    assert_eq!(listed[0]["groups"], json!([{"id":"fast", "name":"Fast"}]));
    assert_eq!(listed[7]["controlType"], "slider");
}

#[test]
fn an_oversized_inventory_is_not_published() {
    let options = json!([{"type":"select", "id":"model", "category":"model",
        "options":[{"value":"x".repeat(600 * 1024)}]}]);
    assert_eq!(inventory(Some(&options), None), None);
}
