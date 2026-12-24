#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::sync::Mutex;
use std::sync::{Arc, PoisonError};

use super::*;
use crate::app_controls::McpThreadIdentity;
use crate::app_controls::desktop::DesktopLink;
use crate::app_controls::tests::test_mcp_with_fake_supervisor;

fn call(mcp: &AppControlsMcpServer, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool("manage_provider_auth", &args, &McpThreadIdentity::default())
}

fn statuses(status: Value) -> Value {
    json!({ "windows": [status], "wsl": [] })
}

fn agent_status() -> Value {
    json!({
        "kind": "acp",
        "installed": true,
        "envKind": "windows",
        "authState": "unauthenticated",
        "authLogoutSupported": false,
        "authMethods": [
            { "id": "web", "name": "Web" },
            { "id": "key", "name": "Key", "type": "env_var",
              "vars": [{ "name": "EXAMPLE_KEY", "value": "fixture-secret" }] },
        ],
    })
}

fn env() -> Value {
    json!({ "kind": "native" })
}

#[test]
fn status_reports_methods_without_their_values() {
    let (_dir, mcp, requests) = test_mcp_with_fake_supervisor(|_, _| Ok(statuses(agent_status())));
    let reply = call(
        &mcp,
        json!({ "action": "status", "agentKind": "acp", "env": env() }),
    )
    .unwrap();
    assert_eq!(reply["authState"], "unauthenticated");
    assert_eq!(reply["terminalLogin"], false);
    assert_eq!(reply["methods"][1]["variables"], json!(["EXAMPLE_KEY"]));
    assert!(!reply.to_string().contains("fixture-secret"));
    let (method, payload) = requests.recv().unwrap();
    assert_eq!(method, "refreshAgentStatuses");
    assert_eq!(payload["scope"]["agentKinds"], json!(["acp"]));
}

#[test]
fn sign_in_authenticates_the_chosen_method_and_reports_failure() {
    let (_dir, mcp, requests) = test_mcp_with_fake_supervisor(|method, payload| {
        match (method, payload["methodId"].as_str()) {
            ("authenticateAcpAgent", Some("web")) => Err("agent said no"),
            _ => Ok(statuses(agent_status())),
        }
    });
    let sign_in = |method: Option<&str>| {
        let mut args = json!({ "action": "sign_in", "agentKind": "acp", "env": env() });
        if let Some(method) = method {
            args["methodId"] = json!(method);
        }
        call(&mcp, args)
    };
    assert_eq!(
        sign_in(None).unwrap_err(),
        "Choose a sign-in method from provider auth status."
    );
    assert_eq!(
        sign_in(Some("key")).unwrap_err(),
        "Enter this method's environment credentials in the provider settings."
    );
    assert_eq!(
        sign_in(Some("web")).unwrap_err(),
        "Provider sign-in was not confirmed. Check provider auth status before retrying."
    );
    let sent: Vec<String> = requests.try_iter().map(|(method, _)| method).collect();
    assert_eq!(
        sent.iter().filter(|m| *m == "authenticateAcpAgent").count(),
        1
    );
}

#[test]
fn sign_out_needs_support_and_terminal_sign_in_needs_the_desktop() {
    let (_dir, mut mcp, requests) = test_mcp_with_fake_supervisor(|_, _| {
        let mut status = agent_status();
        status["loginCommand"] = json!("agent login");
        status["preferTerminalLogin"] = json!(true);
        Ok(statuses(status))
    });
    let error = call(
        &mcp,
        json!({ "action": "sign_out", "agentKind": "acp", "env": env() }),
    )
    .unwrap_err();
    assert_eq!(
        error,
        "This provider does not support sign-out in this environment."
    );

    let terminal =
        json!({ "action": "sign_in", "agentKind": "acp", "env": env(), "terminal": true });
    assert_eq!(
        call(&mcp, terminal.clone()).unwrap_err(),
        "Terminal sign-in requires the owning desktop window."
    );

    let opened = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&opened);
    mcp.desktop = Some(DesktopLink::answering(move |operation, payload| {
        record
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push((operation.to_owned(), payload));
        Ok(json!({ "opened": true }))
    }));
    assert_eq!(
        call(&mcp, terminal).unwrap(),
        json!({ "opened": true, "interaction": "desktop" })
    );
    let opened = opened.lock().unwrap();
    assert_eq!(opened[0].0, "provider-login");
    assert_eq!(opened[0].1["input"]["agentKind"], "acp");
    assert!(
        requests
            .try_iter()
            .all(|(method, _)| method == "refreshAgentStatuses")
    );
}

#[test]
fn a_missing_provider_and_a_missing_runtime_are_named() {
    let (_dir, mcp, _requests) = test_mcp_with_fake_supervisor(|_, _| Ok(statuses(agent_status())));
    let status = |kind: &str, runtime: Option<&str>| {
        let mut args = json!({ "action": "status", "agentKind": kind, "env": env() });
        if let Some(runtime) = runtime {
            args["runtime"] = json!(runtime);
        }
        call(&mcp, args).unwrap_err()
    };
    assert_eq!(
        status("other", None),
        "Provider is not installed in this environment."
    );
    assert_eq!(
        status("acp", Some("gui")),
        "The selected provider runtime is unavailable."
    );
}

#[test]
fn a_runtime_with_its_own_login_replaces_the_providers() {
    let status = json!({
        "authState": "authenticated",
        "loginCommand": "agent login",
        "authMethods": [{ "id": "login" }],
        "runtimeVariants": {
            "own": { "installed": true, "authState": "unknown", "authMethods": [
                { "id": "key", "type": "env_var" }, { "id": "web" }] },
            "shared": { "installed": true, "authUsesProviderLogin": true,
                        "authState": "authenticated" },
        },
    });
    let own = runtime_status(&status, "own").unwrap();
    assert_eq!(own["loginCommand"], Value::Null);
    assert_eq!(
        own["authMethods"],
        json!([{ "id": "key", "type": "env_var" }])
    );
    let shared = runtime_status(&status, "shared").unwrap();
    assert_eq!(shared["loginCommand"], "agent login");
    assert_eq!(shared["authMethods"], json!([{ "id": "login" }]));
}
