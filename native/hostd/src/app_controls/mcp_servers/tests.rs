#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::{Value, json};

use super::*;

fn seeded() -> (tempfile::TempDir, AppControlsMcpServer) {
    let (dir, mcp) = crate::app_controls::tests::test_mcp();
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    let project = json!({
        "id": "p", "name": "P", "createdAt": "2026-01-01T00:00:00.000Z",
        "location": { "kind": kind, "path": dir.path().to_string_lossy() },
    });
    mcp.db
        .execute_op(
            "upsert_project",
            &json!({ "project": project, "sortOrder": 1 }),
        )
        .unwrap();
    (dir, mcp)
}

fn call(mcp: &AppControlsMcpServer, name: &str, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool(name, &args, &McpThreadIdentity::default())
}

fn stdio(id: &str, name: &str) -> Value {
    json!({ "id": id, "name": name, "transport": { "type": "stdio", "command": "run",
        "args": ["--token=arg-secret"], "env": { "KEY": "env-secret" } } })
}

fn stored(mcp: &AppControlsMcpServer, scope: &str) -> Vec<Value> {
    let scope = if scope == "global" {
        Scope::Global
    } else {
        Scope::Project {
            id: "p".to_owned(),
            name: "P".to_owned(),
        }
    };
    mcp.mcp_servers_in(&scope).unwrap()
}

fn assert_no_secrets(reply: &Value) {
    let text = reply.to_string();
    for secret in ["env-secret", "arg-secret", "header-secret", "query-secret"] {
        assert!(!text.contains(secret), "{text}");
    }
}

#[test]
fn replies_redact_and_an_echoed_redaction_keeps_the_stored_secret() {
    let (_dir, mcp) = seeded();
    let remote = json!({ "name": "remote", "transport": { "type": "http",
        "url": "https://example.test/mcp?k=query-secret",
        "headers": { "Authorization": "header-secret" } } });
    let added = call(&mcp, "add_mcp_server", json!({ "server": remote })).unwrap();
    assert_no_secrets(&added);
    let id = added["server"]["id"].as_str().unwrap().to_owned();
    call(
        &mcp,
        "add_mcp_server",
        json!({ "server": stdio("local", "Local"), "projectId": "p" }),
    )
    .unwrap();
    let listed = call(&mcp, "list_mcp_servers", json!({ "projectId": "p" })).unwrap();
    assert_eq!(listed["count"], 2);
    assert_no_secrets(&listed);

    let echoed = added["server"]["transport"].clone();
    let updated = call(
        &mcp,
        "update_mcp_server",
        json!({ "id": id, "patch": { "enabled": false, "transport": echoed } }),
    )
    .unwrap();
    assert_no_secrets(&updated);
    let saved = stored(&mcp, "global");
    assert_eq!(saved[0]["enabled"], false);
    assert_eq!(
        saved[0]["transport"]["headers"]["Authorization"],
        "header-secret"
    );
    assert_eq!(
        saved[0]["transport"]["url"],
        "https://example.test/mcp?k=query-secret"
    );
}

#[test]
fn unsafe_or_conflicting_definitions_are_refused_without_a_write() {
    let (_dir, mcp) = seeded();
    call(
        &mcp,
        "add_mcp_server",
        json!({ "server": stdio("a", "one") }),
    )
    .unwrap();
    let before = stored(&mcp, "global");
    let marker = json!({ "name": "m", "transport": { "type": "stdio", "command": "run",
        "env": { "KEY": "«redacted»" } } });
    let credentials = json!({ "name": "u",
        "transport": { "type": "http", "url": "https://user:pass@example.test/" } });
    for args in [
        json!({ "server": stdio("b", "poracode") }),
        json!({ "server": stdio("b", "bad name") }),
        json!({ "server": stdio("a", "two") }),
        json!({ "server": stdio("b", "ONE") }),
        json!({ "server": marker }),
        json!({ "server": credentials }),
        json!({ "server": stdio("b", "two"), "scope": "global", "projectId": "p" }),
        json!({ "server": stdio("b", "two"), "projectId": "missing" }),
        json!({ "server": stdio("b", "two"), "scope": "project" }),
        json!({ "server": stdio("a", "two"), "projectId": "p" }),
    ] {
        assert!(
            call(&mcp, "add_mcp_server", args.clone()).is_err(),
            "{args}"
        );
    }
    assert!(
        call(
            &mcp,
            "update_mcp_server",
            json!({ "id": "missing", "patch": {} })
        )
        .is_err()
    );
    assert!(
        call(
            &mcp,
            "update_mcp_server",
            json!({ "id": "a", "patch": { "name": "chrome" } })
        )
        .is_err()
    );
    assert_eq!(stored(&mcp, "global"), before);
    assert!(stored(&mcp, "project").is_empty());
    assert!(call(&mcp, "probe_mcp_server", json!({})).is_err());
    let refused = call(&mcp, "authenticate_mcp_server", json!({ "id": "a" })).unwrap_err();
    assert!(refused.contains("HTTP/SSE"), "{refused}");
    assert!(call(&mcp, "authenticate_mcp_server", json!({ "action": "wait" })).is_err());
}

#[test]
fn a_move_keeps_the_secrets_and_removes_the_source() {
    let (_dir, mcp) = seeded();
    call(
        &mcp,
        "add_mcp_server",
        json!({ "server": stdio("a", "one") }),
    )
    .unwrap();
    let moved = call(
        &mcp,
        "move_mcp_server",
        json!({ "id": "a", "scope": "project", "projectId": "p" }),
    )
    .unwrap();
    assert_no_secrets(&moved);
    assert!(stored(&mcp, "global").is_empty());
    assert_eq!(
        stored(&mcp, "project")[0]["transport"]["env"]["KEY"],
        "env-secret"
    );
    let removed = call(
        &mcp,
        "remove_mcp_server",
        json!({ "id": "a", "projectId": "p" }),
    )
    .unwrap();
    assert_eq!(removed["removed"], true);
    assert!(stored(&mcp, "project").is_empty());
}
