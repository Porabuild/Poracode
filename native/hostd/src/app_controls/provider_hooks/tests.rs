#![allow(clippy::unwrap_used, clippy::expect_used)]

use super::*;
use crate::app_controls::McpThreadIdentity;
use crate::app_controls::tests::test_mcp_with_supervisor;

fn call(mcp: &AppControlsMcpServer, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool(
        "manage_provider_hooks",
        &args,
        &McpThreadIdentity::default(),
    )
}

/// Only refusals and reads: a successful change belongs to the supervisor's
/// tests, which can point it at a scratch home.
#[test]
fn hook_status_and_refusals_come_from_the_supervisor() {
    let (_dir, mcp, _native) = test_mcp_with_supervisor();
    let status = call(
        &mcp,
        json!({ "action": "status", "agentKind": "codex", "envs": [{ "kind": "native" }] }),
    )
    .unwrap();
    assert_eq!(status["statuses"][0]["supported"], false, "{status}");

    for action in ["install", "uninstall"] {
        let error = call(
            &mcp,
            json!({ "action": action, "agentKind": "codex", "env": { "kind": "native" } }),
        )
        .unwrap_err();
        assert!(error.contains("not supported for codex"), "{error}");
    }
    let error = call(&mcp, json!({ "action": "install", "agentKind": "grok" })).unwrap_err();
    assert!(error.contains("env.kind"), "{error}");
}
