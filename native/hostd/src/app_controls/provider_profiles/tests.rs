#![allow(clippy::unwrap_used, clippy::expect_used)]

use super::*;
use crate::app_controls::McpThreadIdentity;
use crate::app_controls::tests::test_mcp;

fn call(mcp: &AppControlsMcpServer, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool(
        "manage_provider_profiles",
        &args,
        &McpThreadIdentity::default(),
    )
}

fn create() -> Value {
    json!({
        "action": "create", "driver": "claude", "id": "work", "displayName": "Work",
        "config": { "configDir": "~/profiles/work" },
        "environment": { "EXAMPLE_TOKEN": { "value": "fixture-secret", "sensitive": true } },
    })
}

fn get(mcp: &AppControlsMcpServer) -> Value {
    call(mcp, json!({ "action": "get", "instanceId": "work" })).unwrap()
}

fn saved_value(mcp: &AppControlsMcpServer, name: &str) -> Value {
    mcp.settings.read_field("agentInstances").unwrap()["work"]["environment"][name]["value"].clone()
}

#[test]
fn environment_values_are_sealed_kept_and_never_returned() {
    let (_dir, mcp) = test_mcp();
    call(&mcp, create()).unwrap();
    let sealed = saved_value(&mcp, "EXAMPLE_TOKEN");
    assert!(sealed.as_str().unwrap().starts_with("lc-safe:v1:"));

    let first = get(&mcp);
    assert_eq!(first["agentKind"], "claude:work");
    assert_eq!(
        first["environment"],
        json!([{ "name": "EXAMPLE_TOKEN", "sensitive": true }])
    );
    assert!(!first.to_string().contains("lc-safe"));

    let patch = |revision: &Value, extra: Value| {
        let mut args = json!({
            "action": "set_environment", "instanceId": "work", "revision": revision,
        });
        for (key, value) in extra.as_object().unwrap() {
            args[key] = value.clone();
        }
        call(&mcp, args)
    };
    let region = json!({ "environment": { "REGION": { "value": "eu" } } });
    patch(&first["revision"], region).unwrap();
    assert_eq!(saved_value(&mcp, "EXAMPLE_TOKEN"), sealed);
    assert_eq!(saved_value(&mcp, "REGION"), "eu");

    assert_eq!(
        patch(&first["revision"], json!({ "remove": ["REGION"] })).unwrap_err(),
        CHANGED
    );
    patch(&get(&mcp)["revision"], json!({ "remove": ["REGION"] })).unwrap();
    assert_eq!(saved_value(&mcp, "REGION"), Value::Null);

    let replayed = json!({ "environment": { "COPY": { "value": sealed, "sensitive": true } } });
    assert!(patch(&get(&mcp)["revision"], replayed).is_err());
}

#[test]
fn profiles_are_listed_edited_and_removed_by_revision() {
    let (_dir, mcp) = test_mcp();
    call(&mcp, create()).unwrap();
    let listed = call(&mcp, json!({ "action": "list" })).unwrap();
    assert_eq!(listed["count"], 1);
    assert_eq!(listed["profiles"][0]["displayName"], "Work");

    let change = |action: &str, revision: &Value| {
        let mut args = json!({ "action": action, "instanceId": "work", "revision": revision });
        if action == "update" {
            args["enabled"] = json!(false);
        }
        call(&mcp, args)
    };
    let stale = get(&mcp)["revision"].clone();
    change("update", &stale).unwrap();
    assert_eq!(get(&mcp)["enabled"], false);
    assert_eq!(change("remove", &stale).unwrap_err(), CHANGED);
    let current = get(&mcp)["revision"].clone();
    assert_eq!(
        change("remove", &current).unwrap(),
        json!({ "removed": "work" })
    );
    assert_eq!(
        call(&mcp, json!({ "action": "get", "instanceId": "work" })).unwrap_err(),
        NOT_FOUND
    );
}

#[test]
fn a_session_only_host_takes_no_profile_secret() {
    let (dir, mcp) = test_mcp();
    std::fs::write(
        dir.path().join("host-credentials.json"),
        r#"{"mode":"session-only"}"#,
    )
    .unwrap();
    let error = call(&mcp, create()).unwrap_err();
    assert!(error.contains("session-only"), "{error}");
    let listed = call(&mcp, json!({ "action": "list" })).unwrap();
    assert_eq!(listed["count"], 0);
}

#[test]
fn drivers_name_their_credential_variable() {
    let (_dir, mcp) = test_mcp();
    let drivers = call(&mcp, json!({ "action": "drivers" })).unwrap();
    let rows = drivers["drivers"].as_array().unwrap();
    assert_eq!(rows.len(), PROFILE_DRIVERS.len());
    assert!(rows.iter().any(|row| row["driver"] == "claude"));
}
