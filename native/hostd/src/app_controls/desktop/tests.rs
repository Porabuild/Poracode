#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::sync::Mutex;

use super::*;
use crate::app_controls::McpThreadIdentity;
use crate::app_controls::tests::test_mcp;

fn call(mcp: &AppControlsMcpServer, name: &str, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool(name, &args, &McpThreadIdentity::default())
}

/// A desktop that answers like the Electron handler and records requests.
fn link_desktop(mcp: &mut AppControlsMcpServer) -> Arc<Mutex<Vec<(String, Value)>>> {
    let sent = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&sent);
    mcp.desktop = Some(DesktopLink {
        request: Box::new(move |operation, payload| {
            record
                .lock()
                .unwrap()
                .push((operation.to_owned(), payload.clone()));
            Ok(match payload["command"]["action"].as_str() {
                Some("list") => json!({ "action": "list", "ports": [
                    { "port": 3000, "address": "127.0.0.1" },
                    { "port": 4000, "address": "127.0.0.1" },
                ] }),
                Some("close") => json!({ "action": "close", "closed": true }),
                _ => json!({ "action": "open", "opened": false }),
            })
        }),
        update_status: Box::new(|| Some(json!({ "type": "update-available", "version": "9.0.0" }))),
    });
    sent
}

#[test]
fn a_headless_host_says_what_it_cannot_do() {
    let (_dir, mcp) = test_mcp();
    let update = call(&mcp, "check_for_update", json!({})).unwrap();
    assert_eq!(update["supported"], false);
    let error = call(&mcp, "list_local_ports", json!({})).unwrap_err();
    assert_eq!(error, NO_DESKTOP_PORTS);
}

#[test]
fn the_desktop_serves_updates_and_ports() {
    let (_dir, mut mcp) = test_mcp();
    let sent = link_desktop(&mut mcp);

    let update = call(&mcp, "check_for_update", json!({})).unwrap();
    assert_eq!(update["status"], "update-available");
    assert_eq!(update["availableVersion"], "9.0.0");

    let ports = call(&mcp, "list_local_ports", json!({ "port": 4000 })).unwrap();
    assert_eq!(ports["count"], 1);
    assert_eq!(ports["ports"][0]["port"], 4000);

    let listener = json!({ "port": 3000, "address": "127.0.0.1" });
    call(&mcp, "open_local_port", listener).unwrap();
    let closed = call(
        &mcp,
        "close_local_port",
        json!({ "port": 3000, "address": "127.0.0.1", "pid": 42, "processStartedAt": "s" }),
    )
    .unwrap();
    assert_eq!(closed, json!({ "closed": true }));

    let sent = sent.lock().unwrap();
    assert_eq!(sent[0].0, "check-for-update");
    assert_eq!(
        sent[2].1,
        json!({ "version": 1, "command": {
            "action": "open", "port": 3000, "address": "127.0.0.1", "target": "app" } })
    );
    assert_eq!(sent[3].1["command"]["action"], "close");
}

#[test]
fn an_incomplete_or_protected_listener_is_never_sent() {
    let (_dir, mut mcp) = test_mcp();
    let sent = link_desktop(&mut mcp);
    for args in [
        json!({ "port": 3000, "address": "127.0.0.1", "pid": 4, "processStartedAt": "s" }),
        json!({ "port": 3000, "address": "127.0.0.1", "pid": 42 }),
        json!({ "port": 0, "address": "127.0.0.1", "pid": 42, "processStartedAt": "s" }),
    ] {
        assert!(
            call(&mcp, "close_local_port", args.clone()).is_err(),
            "{args}"
        );
    }
    assert!(sent.lock().unwrap().is_empty());
}
