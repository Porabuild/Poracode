#![allow(clippy::unwrap_used, clippy::expect_used)]

use super::*;
use crate::app_controls::McpThreadIdentity;
use crate::app_controls::tests::test_mcp_with_fake_supervisor;

fn call(mcp: &AppControlsMcpServer, name: &str, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool(name, &args, &McpThreadIdentity::default())
}

fn target(action: &str) -> Value {
    json!({ "action": action, "agentKind": "deepseek", "env": { "kind": "native" } })
}

fn with(mut args: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        args[key] = value.clone();
    }
    args
}

fn routes() -> Value {
    json!({
        "ok": true,
        "revision": "r1",
        "catalog": [],
        "providers": [{ "id": "mine",
            "baseURL": "https://user:fixture-pass@models.example/v1?key=fixture-query#part" }],
    })
}

fn route() -> Value {
    json!({ "id": "mine", "name": "Mine", "protocol": "openai-responses", "modelIds": ["m"] })
}

#[test]
fn route_endpoints_are_listed_without_secrets() {
    let (_dir, mcp, _requests) = test_mcp_with_fake_supervisor(|_, _| Ok(routes()));
    let reply = call(&mcp, "manage_model_providers", target("list")).unwrap();
    assert_eq!(
        reply["providers"][0]["baseURL"],
        "https://models.example/v1"
    );
    assert!(!reply.to_string().contains("fixture-"));
}

#[test]
fn an_edit_without_a_url_keeps_the_saved_one() {
    let (_dir, mcp, requests) = test_mcp_with_fake_supervisor(|method, _| match method {
        "refreshAgentStatuses" => Err("discovery failed"),
        _ => Ok(routes()),
    });
    let save = |revision: &str| {
        let extra = json!({ "create": false, "revision": revision, "provider": route() });
        call(&mcp, "manage_model_providers", with(target("save"), extra)).unwrap()
    };
    assert_eq!(save("old"), json!({ "ok": false, "reason": "conflict" }));
    assert_eq!(requests.try_iter().count(), 1);

    let reply = save("r1");
    assert!(reply["refreshWarning"].is_string());
    let sent: Vec<(String, Value)> = requests.try_iter().collect();
    assert_eq!(sent[1].1["action"], "save");
    assert_eq!(
        sent[1].1["provider"]["baseURL"],
        routes()["providers"][0]["baseURL"]
    );
}

#[test]
fn a_failed_key_save_never_repeats_the_key() {
    let (dir, mcp, requests) =
        test_mcp_with_fake_supervisor(|_, _| Err("harness echoed fixture-key"));
    let extra = json!({
        "create": true, "revision": "r1", "provider": route(), "apiKey": "fixture-key",
    });
    let save = with(target("save"), extra);
    let error = call(&mcp, "manage_model_providers", save.clone()).unwrap_err();
    assert!(error.starts_with("Model provider save could not be confirmed."));
    assert_eq!(requests.recv().unwrap().1["apiKey"], "fixture-key");

    std::fs::write(
        dir.path().join("host-credentials.json"),
        r#"{"mode":"session-only"}"#,
    )
    .unwrap();
    let error = call(&mcp, "manage_model_providers", save).unwrap_err();
    assert!(error.contains("session-only"), "{error}");
    assert!(requests.try_recv().is_err());
}

#[test]
fn accounts_are_listed_by_label_and_removed_by_id() {
    let (_dir, mcp, requests) = test_mcp_with_fake_supervisor(|method, _| match method {
        "manageAgentCredentials" => Ok(json!({ "providers": [
            { "id": "openai", "label": "OpenAI", "token": "fixture-token" }] })),
        _ => Ok(json!({})),
    });
    let listed = call(&mcp, "manage_provider_credentials", target("list")).unwrap();
    assert_eq!(
        listed,
        json!({ "providers": [{ "id": "openai", "label": "OpenAI" }] })
    );
    let remove = with(target("remove"), json!({ "credentialId": "openai" }));
    call(&mcp, "manage_provider_credentials", remove).unwrap();
    let sent: Vec<(String, Value)> = requests.try_iter().collect();
    assert_eq!(sent[1].1["credentialId"], "openai");
    assert_eq!(sent[2].0, "refreshAgentStatuses");
    assert!(call(&mcp, "manage_provider_credentials", target("remove")).is_err());
}

#[test]
fn package_changes_need_an_exact_target() {
    let (_dir, mcp, requests) = test_mcp_with_fake_supervisor(|_, _| {
        Ok(json!({ "packages": [{ "target": "a", "id": "a", "path": "/private" }] }))
    });
    assert_eq!(
        call(&mcp, "manage_provider_plugins", target("install")).unwrap_err(),
        "target is required"
    );
    assert!(requests.try_recv().is_err());
    let install = with(target("install"), json!({ "target": "a" }));
    let reply = call(&mcp, "manage_provider_plugins", install).unwrap();
    assert_eq!(reply, json!({ "packages": [{ "target": "a", "id": "a" }] }));
}
