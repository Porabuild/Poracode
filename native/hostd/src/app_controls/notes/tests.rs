#![allow(clippy::expect_used)]

use serde_json::{Value, json};

use crate::app_controls::tests::{seed_project, test_mcp};
use crate::app_controls::{AppControlsMcpServer, McpThreadIdentity};

fn run(server: &AppControlsMcpServer, operation: &str, params: Value) -> Result<Value, String> {
    server.dispatch_tool(
        "poracode_run",
        &json!({ "operation": operation, "params": params }),
        &McpThreadIdentity::default(),
    )
}

fn stored(server: &AppControlsMcpServer) -> Value {
    server
        .db
        .project_notes("p")
        .expect("read notes")
        .expect("project")
}

fn content(text: &str) -> Value {
    json!({
        "doc": { "type": "doc", "content": [{ "type": "text", "text": text }] },
        "todos": [{ "id": "t1", "text": text, "done": false, "createdAt": "2026-01-01" }],
    })
}

fn server_with_notes() -> (tempfile::TempDir, AppControlsMcpServer, Value) {
    let (dir, server) = test_mcp();
    seed_project(&server, "p", json!({"kind": "posix", "path": "/repo"}));
    let mut params = json!({ "projectId": "p", "baseRevision": null });
    params["replacement"] = content("kept");
    let saved = run(&server, "update_project_notes", params).expect("first save");
    assert_eq!(saved["status"], "saved");
    (dir, server, saved["notes"].clone())
}

#[test]
fn guarded_replacement_is_saved() {
    let (_dir, server, first) = server_with_notes();
    assert_eq!(first["doc"], content("kept")["doc"]);
    assert_eq!(first["todos"], content("kept")["todos"]);

    let mut params = json!({ "projectId": "p", "baseRevision": first["revision"] });
    params["replacement"] = content("next");
    let saved = run(&server, "update_project_notes", params).expect("save");
    assert_eq!(saved["status"], "saved");
    assert_eq!(stored(&server)["doc"], content("next")["doc"]);
    assert_eq!(stored(&server)["todos"], content("next")["todos"]);
}

#[test]
fn malformed_or_empty_updates_change_nothing() {
    let (_dir, server, first) = server_with_notes();
    let revision = first["revision"].clone();
    let body = content("next");
    for params in [
        json!({ "projectId": "p" }),
        json!({ "projectId": "p", "doc": body["doc"] }),
        json!({ "projectId": "p", "doc": body["doc"], "todos": body["todos"] }),
        json!({ "projectId": "p", "baseRevision": revision }),
        json!({ "projectId": "p", "replacement": body }),
        json!({ "projectId": "p", "baseRevision": revision, "replacement": {} }),
        json!({ "projectId": "p", "baseRevision": revision, "replacement": { "doc": null } }),
        json!({ "projectId": "p", "baseRevision": revision, "replacement": { "todos": [] } }),
        json!({ "projectId": "p", "baseRevision": revision,
                "replacement": { "doc": null, "todos": [{ "text": "no id" }] } }),
        json!({ "projectId": "p", "baseRevision": revision,
                "replacement": { "doc": null, "todos": [], "extra": 1 } }),
        json!({ "projectId": "p", "baseRevision": revision, "replacement": body, "doc": null }),
    ] {
        assert!(
            run(&server, "update_project_notes", params.clone()).is_err(),
            "{params}"
        );
        assert_eq!(stored(&server), first, "{params}");
    }
}

#[test]
fn stale_revision_returns_the_latest_notes() {
    let (_dir, server, first) = server_with_notes();
    for base in [json!("stale"), Value::Null] {
        let mut params = json!({ "projectId": "p", "baseRevision": base });
        params["replacement"] = content("next");
        let reply = run(&server, "update_project_notes", params).expect("conflict reply");
        assert_eq!(reply, json!({ "status": "conflict", "notes": first }));
        assert_eq!(stored(&server), first);
    }
}
