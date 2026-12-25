#![allow(clippy::unwrap_used, clippy::expect_used)]

use super::*;
use crate::app_controls::McpThreadIdentity;
use crate::app_controls::tests::test_mcp_with_supervisor;

fn call(mcp: &AppControlsMcpServer, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool(
        "manage_plugin_accounts",
        &args,
        &McpThreadIdentity::default(),
    )
}

/// The one server is a closed loopback port: no sign-in can start.
fn install_plugin(root: &std::path::Path) {
    let plugin = root.join("plugins").join("demo");
    std::fs::create_dir_all(&plugin).unwrap();
    std::fs::write(
        plugin.join("plugin.json"),
        r#"{"name":"demo","version":"1.0.0","description":"Demo"}"#,
    )
    .unwrap();
    std::fs::write(
        plugin.join("mcp.json"),
        r#"{"mcpServers":{"docs":{"type":"streamable-http","url":"http://127.0.0.1:9/mcp"}}}"#,
    )
    .unwrap();
}

#[test]
fn accounts_are_managed_by_the_supervisor() {
    let (dir, mcp, _supervisor) = test_mcp_with_supervisor();
    install_plugin(dir.path());
    let list = json!({ "action": "list", "pluginName": "demo" });
    assert_eq!(call(&mcp, list.clone()).unwrap(), json!({ "accounts": [] }));

    let begin = json!({
        "action": "begin", "pluginName": "demo", "serverName": "docs", "label": "Work",
    });
    let reply = call(&mcp, begin).unwrap();
    assert_eq!(reply["authorization"]["status"], "error", "{reply}");
    assert_eq!(reply["accounts"], json!([]));

    let select = json!({
        "action": "select", "pluginName": "demo", "serverName": "docs",
        "accountId": "00000000-0000-4000-8000-000000000000",
    });
    assert!(
        call(&mcp, select)
            .unwrap_err()
            .ends_with("Plugin account not found.")
    );

    let wait = json!({ "action": "wait", "pluginName": "demo", "flowId": "missing" });
    let reply = call(&mcp, wait).unwrap();
    assert_ne!(reply["status"], "authorized");
    assert_eq!(reply["accounts"], json!([]));
}

#[test]
fn changes_name_what_they_are_missing() {
    let (dir, mcp, _supervisor) = test_mcp_with_supervisor();
    install_plugin(dir.path());
    let error = |args: Value| call(&mcp, args).unwrap_err();
    assert_eq!(
        error(json!({ "action": "begin", "pluginName": "demo" })),
        "Provide a serverName from list_plugins."
    );
    assert_eq!(
        error(json!({ "action": "begin", "pluginName": "demo", "serverName": "docs" })),
        "Provide a user-assigned account label."
    );
    assert_eq!(
        error(json!({ "action": "logout", "pluginName": "demo", "serverName": "docs" })),
        "Provide an accountId from manage_plugin_accounts with action list."
    );
}
