#![allow(clippy::unwrap_used, clippy::expect_used)]

use super::*;
use crate::app_controls::McpThreadIdentity;
use crate::app_controls::tests::test_mcp;

fn query() -> Query<'static> {
    Query {
        kind: None,
        presentation: None,
        variant: None,
        composer_options: false,
        saved_modes: Value::Null,
    }
}

fn statuses() -> Value {
    json!({
        "fromCache": true,
        "windows": [{
            "kind": "alpha",
            "label": "Alpha",
            "installed": true,
            "authState": "authenticated",
            "executablePath": "C:/alpha.exe",
            "envKind": "windows",
            "loginCommand": "alpha login",
            "capabilities": {
                "presentationMode": "terminal",
                "presentationModes": ["terminal", "gui"],
                "models": [{ "id": "term-1" }],
                "defaultEffort": "high",
                "presentationCapabilities": { "gui": { "models": [{ "id": "chat-1" }] } },
            },
            "presentationAuthStates": { "gui": "missing" },
            "runtimeVariants": {
                "sdk": {
                    "presentationMode": "gui",
                    "installed": true,
                    "authState": "unknown",
                    "capabilities": { "models": [{ "id": "sdk-1" }] },
                },
            },
        }],
        "wsl": [
            { "kind": "alpha", "envDistro": "Ubuntu", "capabilities": {} },
            { "kind": "alpha", "envDistro": "Debian", "capabilities": {} },
        ],
    })
}

#[test]
fn status_rows_are_reported_without_login_details() {
    let reply = reply(&statuses(), None, &query());
    assert_eq!(reply["fromCache"], true);
    assert_eq!(reply["wsl"].as_array().unwrap().len(), 2);
    let row = &reply["native"][0];
    assert_eq!(row["path"], "C:/alpha.exe");
    assert_eq!(row["env"], "windows");
    assert_eq!(row["runtimeVariants"]["sdk"]["authState"], "unknown");
    assert!(row.get("composerOptions").is_none());
    assert!(!reply.to_string().contains("alpha login"));
}

#[test]
fn composer_options_follow_the_presentation_and_runtime() {
    let statuses = statuses();
    let mut wanted = query();
    wanted.composer_options = true;
    wanted.saved_modes = json!({ "alpha": "terminal" });
    let row = reply(&statuses, None, &wanted)["native"][0].clone();
    assert_eq!(row["presentationMode"], "terminal");
    assert_eq!(row["defaultModel"], "term-1");

    // Chat has one named runtime, so its catalog and auth state apply.
    wanted.presentation = Some("gui");
    let row = reply(&statuses, None, &wanted)["native"][0].clone();
    assert_eq!(row["defaultModel"], "sdk-1");
    assert_eq!(row["authState"], "unknown");

    let mut statuses = statuses;
    statuses["windows"][0]
        .as_object_mut()
        .unwrap()
        .remove("runtimeVariants");
    let row = reply(&statuses, None, &wanted)["native"][0].clone();
    assert_eq!(row["defaultModel"], "chat-1");
    assert_eq!(row["authState"], "missing");
    assert!(row["composerOptions"].get("defaultEffort").is_none());
}

#[test]
fn a_project_sees_only_its_environment() {
    let project = json!({ "id": "p", "location": { "kind": "wsl", "distro": "Debian" } });
    let reply_wsl = reply(&statuses(), Some(&project), &query());
    assert!(reply_wsl.get("native").is_none());
    assert_eq!(reply_wsl["wsl"].as_array().unwrap().len(), 1);
    assert_eq!(reply_wsl["wsl"][0]["distro"], "Debian");

    let project = json!({ "id": "p", "location": { "kind": "windows" } });
    let reply_native = reply(&statuses(), Some(&project), &query());
    assert!(reply_native.get("wsl").is_none());
    assert_eq!(reply_native["projectId"], "p");
}

#[test]
fn unknown_arguments_and_projects_are_refused() {
    let (_dir, mcp) = test_mcp();
    for args in [
        json!({ "privacy": true }),
        json!({ "presentationMode": "web" }),
        json!({ "projectId": "missing" }),
    ] {
        assert!(
            mcp.dispatch_tool(
                "list_installed_agents",
                &args,
                &McpThreadIdentity::default()
            )
            .is_err(),
            "{args}"
        );
    }
}
