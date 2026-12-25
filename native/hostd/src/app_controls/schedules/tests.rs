#![allow(clippy::unwrap_used, clippy::expect_used)]

use super::*;
use crate::durable::tests::{shared_state, test_services};
use crate::events::EventBus;
use crate::ownership::OwnerLease;

fn mcp() -> (
    tempfile::TempDir,
    AppControlsMcpServer,
    Arc<DurableServices>,
    OwnerLease,
) {
    let dir = tempfile::tempdir().expect("tempdir");
    let (durable, lease) = test_services(dir.path());
    let (db, events): (_, Arc<EventBus>) = shared_state(&durable);
    let server = AppControlsMcpServer::new(
        "token".to_owned(),
        "1.0.0".to_owned(),
        db,
        events,
        Arc::new(
            crate::settings_authority::SettingsAuthority::open(dir.path()).expect("authority"),
        ),
        None,
    )
    .with_durable(&durable);
    (dir, server, durable, lease)
}

fn call(server: &AppControlsMcpServer, name: &str, args: Value) -> Result<Value, String> {
    server.dispatch_tool(name, &args, &McpThreadIdentity::default())
}

#[test]
fn a_partial_update_keeps_every_other_field() {
    let (_dir, server, _durable, _lease) = mcp();
    let created = call(
        &server,
        "create_schedule",
        json!({
            "name": "Check", "prompt": "Look", "agentKind": "codex",
            "config": { "model": "m" }, "projectId": HOME_PROJECT_ID,
            "recurrence": { "kind": "hourly", "minute": 5 }
        }),
    )
    .expect("create");
    assert_eq!(created["enabled"], true);
    assert!(created.get("projectId").is_none());
    let id = created["id"].clone();

    let updated = call(
        &server,
        "update_schedule",
        json!({ "id": id, "enabled": false }),
    )
    .expect("update");

    for key in [
        "name",
        "prompt",
        "agentKind",
        "config",
        "recurrence",
        "automation",
    ] {
        assert_eq!(updated[key], created[key], "{key}");
    }
    assert_eq!(updated["enabled"], false);
    let runs = call(&server, "list_schedule_runs", json!({ "scheduleId": id })).expect("runs");
    assert_eq!(runs, json!([]));
    let inbox = call(&server, "list_schedule_run_inbox", json!({})).expect("inbox");
    assert_eq!(inbox, json!([]));
    assert_eq!(
        call(&server, "delete_schedule", json!({ "id": id })).expect("delete"),
        json!({ "deleted": true, "id": id })
    );
    assert!(call(&server, "delete_schedule", json!({ "id": id })).is_err());
}

#[test]
fn a_shell_command_needs_no_agent_and_keeps_its_end_date() {
    let (_dir, server, _durable, _lease) = mcp();
    let created = call(
        &server,
        "create_schedule",
        json!({
            "name": "Tests", "prompt": "bun run test",
            "recurrence": { "kind": "hourly", "minute": 5 },
            "automation": {
            "version": 1, "mode": { "kind": "new-thread" }, "maxRuntimeSeconds": 60,
            "maxIterations": null, "stopOnError": false, "misfirePolicy": "coalesce",
            "retryPolicy": { "kind": "none" }, "completionPolicy": { "kind": "none" },
            "action": "shell", "endsAt": "2999-01-01T00:00:00Z"
        }
        }),
    )
    .expect("create");
    assert_eq!(created["agentKind"], "shell");
    assert_eq!(created["automation"]["action"], "shell");

    let renamed = call(
        &server,
        "update_schedule",
        json!({ "id": created["id"], "name": "All tests" }),
    )
    .expect("update");
    assert_eq!(renamed["automation"], created["automation"]);
    assert_eq!(renamed["automation"]["endsAt"], "2999-01-01T00:00:00.000Z");
}

#[test]
fn mistyped_and_unsupported_input_is_reported() {
    let (_dir, server, _durable, _lease) = mcp();
    let unknown = call(
        &server,
        "create_schedule",
        json!({ "name": "n", "prompt": "p", "schedule": "daily",
                "recurrence": { "kind": "hourly", "minute": 1 } }),
    );
    assert_eq!(
        unknown,
        Err("arguments.schedule is not a recognized argument.".to_owned())
    );
    let no_defaults = call(
        &server,
        "create_schedule",
        json!({ "name": "n", "prompt": "p", "recurrence": { "kind": "hourly", "minute": 1 } }),
    );
    assert!(no_defaults.is_err());
    for name in specs().iter().map(|spec| spec.name) {
        assert!(
            server
                .schedule_tool(name, &json!({}), &McpThreadIdentity::default())
                .is_some(),
            "{name}"
        );
    }
}
