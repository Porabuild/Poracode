#![allow(clippy::unwrap_used, clippy::expect_used)]

use super::*;
use crate::app_controls::tests::test_mcp_with_supervisor;

fn call(mcp: &AppControlsMcpServer, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool(
        "manage_provider_installation",
        &args,
        &McpThreadIdentity::default(),
    )
}

fn install_records(mcp: &AppControlsMcpServer) {
    mcp.settings
        .edit_field("acpRegistryInstalledAgents", |_| {
            Ok(json!({
                "first": { "id": "first", "adapterKind": "acp-generic:first" },
                "second": { "id": "second", "adapterKind": "acp-generic:second" },
            }))
        })
        .unwrap();
}

#[test]
fn installed_agents_are_paged_and_removal_needs_a_record() {
    let (_dir, mcp, _native) = test_mcp_with_supervisor();
    install_records(&mcp);
    let page = call(&mcp, json!({ "action": "installed", "limit": 1 })).unwrap();
    assert_eq!(page["count"], 2);
    assert_eq!(page["nextOffset"], 1);
    assert_eq!(page["installed"][0]["id"], "first");

    let unknown = call(&mcp, json!({ "action": "remove", "agentId": "third" })).unwrap_err();
    assert!(unknown.contains("No registry installation"), "{unknown}");

    let removed = call(&mcp, json!({ "action": "remove", "agentId": "first" })).unwrap();
    assert!(removed["installed"].get("first").is_none(), "{removed}");
}

#[test]
fn a_thread_cannot_remove_its_own_provider() {
    let (_dir, mcp, _native) = test_mcp_with_supervisor();
    install_records(&mcp);
    let project = json!({
        "id": "p", "name": "p", "createdAt": "2026-01-01T00:00:00.000Z",
        "location": { "kind": "windows", "path": "C:/p" },
    });
    let thread = json!({
        "id": "t", "projectId": "p", "title": "T", "agentKind": "acp-generic:first",
        "config": {}, "status": "inactive", "attention": "none",
        "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z",
    });
    for (op, row) in [
        (
            "upsert_project",
            json!({ "project": project, "sortOrder": 0 }),
        ),
        ("upsert_thread", json!({ "thread": thread, "sortOrder": 0 })),
    ] {
        mcp.db.execute_op(op, &row).unwrap();
    }
    let identity = McpThreadIdentity {
        thread_id: Some("t".to_owned()),
        ..McpThreadIdentity::default()
    };
    let refused = mcp
        .dispatch_tool(
            "manage_provider_installation",
            &json!({ "action": "remove", "agentId": "first" }),
            &identity,
        )
        .unwrap_err();
    assert!(refused.contains("different provider"), "{refused}");
}

#[test]
fn malformed_requests_are_refused_and_unknown_providers_are_not_updated() {
    let (_dir, mcp, _native) = test_mcp_with_supervisor();
    for args in [
        json!({ "action": "purge" }),
        json!({ "action": "installed", "agentId": "x" }),
        json!({ "action": "install" }),
        json!({ "action": "install", "agentId": "x", "target": { "kind": "wsl" } }),
        json!({ "action": "update_binary", "agentKind": "x" }),
    ] {
        assert!(call(&mcp, args.clone()).is_err(), "{args}");
    }
    let update = call(
        &mcp,
        json!({ "action": "update_binary", "agentKind": "no-such-agent",
            "env": { "kind": "native" } }),
    )
    .unwrap();
    assert_eq!(update, json!({ "ok": false, "strategy": "unsupported" }));
}

#[test]
fn registry_search_returns_public_fields_only() {
    let registry = json!({ "version": "1", "agents": [
        { "id": "one", "name": "One", "description": "Edits code", "distribution": { "env": {} } },
        { "id": "two", "name": "Two", "description": "Reads logs" },
    ] });
    let reply = registry_page(&json!({}), &registry, Some("code")).unwrap();
    assert_eq!(reply["version"], "1");
    assert_eq!(reply["count"], 1);
    assert_eq!(
        reply["agents"][0],
        json!({ "id": "one", "name": "One", "description": "Edits code" })
    );
}
