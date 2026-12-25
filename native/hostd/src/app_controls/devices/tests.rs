#![allow(clippy::unwrap_used, clippy::expect_used)]

use base64::Engine as _;

use super::*;
use crate::app_controls::tests::{caller, seed_project, seed_thread, test_mcp};
use crate::device_workspace::FRAME_TESTS;

/// A host with threads `t` and `u` and mock devices: no emulator or simulator.
fn host(devices: Vec<Value>) -> (tempfile::TempDir, AppControlsMcpServer) {
    let (dir, mcp) = test_mcp();
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let mcp = mcp.with_host_root(dir.path().to_path_buf(), auth);
    seed_project(&mcp, "p", json!({ "kind": "posix", "path": "/p" }));
    seed_thread(&mcp, "t", json!({}));
    seed_thread(&mcp, "u", json!({}));
    crate::device_workspace::register_mock_devices_for_test(Some(dir.path()), devices);
    (dir, mcp)
}

fn mock(id: &str, platform: &str, state: &str) -> Value {
    let mut png = std::io::Cursor::new(Vec::new());
    image::RgbaImage::from_pixel(2, 4, image::Rgba([1, 2, 3, 255]))
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    json!({
        "id": id, "name": id, "platform": platform, "state": state,
        "input": true, "accessibility": false,
        "mockFrameBase64": base64::engine::general_purpose::STANDARD.encode(png.into_inner()),
    })
}

fn phone() -> Value {
    mock("phone", "android", "running")
}

fn run(mcp: &AppControlsMcpServer, thread: &str, name: &str, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool(name, &args, &caller(thread))
}

#[test]
fn an_agent_attaches_sees_and_drives_a_device() {
    let _frames = FRAME_TESTS.lock().unwrap_or_else(|p| p.into_inner());
    let (_dir, mcp) = host(vec![phone()]);

    let list = run(&mcp, "t", "list_devices", json!({})).unwrap();
    assert_eq!(list["devices"][0]["id"], "phone");
    assert!(list["devices"][0].get("mockFrameBase64").is_none());

    let error = run(&mcp, "t", "screenshot_device", json!({})).unwrap_err();
    assert!(error.starts_with("Attach a device"), "{error}");

    let session = run(&mcp, "t", "open_device", json!({ "deviceId": "phone" })).unwrap();
    assert_eq!(session["threadId"], "t");
    assert_eq!(session["access"], "control");
    assert_eq!(session["agentAccess"], "control");
    assert!(session["device"].get("mockFrameBase64").is_none());
    // Opening again is the same session, not a second one.
    let again = run(&mcp, "t", "open_device", json!({ "deviceId": "phone" })).unwrap();
    assert_eq!(again["id"], session["id"]);

    let frame = run(&mcp, "t", "screenshot_device", json!({})).unwrap();
    assert_eq!(frame["mimeType"], "image/jpeg");
    let (width, height) = (frame["width"].as_u64(), frame["height"].as_u64());
    assert_eq!(height, width.map(|width| width * 2), "{frame}");

    let tap = json!({ "kind": "tap", "frameId": frame["id"], "x": 0.5, "y": 0.5 });
    let tapped = run(&mcp, "t", "control_device", tap).unwrap();
    assert_eq!(tapped, json!({ "version": 1, "delivered": true }));
    let stale = json!({ "kind": "tap", "frameId": "gone", "x": 0.5, "y": 0.5 });
    let error = run(&mcp, "t", "control_device", stale).unwrap_err();
    assert_eq!(error, "Capture a fresh frame.");
    for bad in [
        json!({ "kind": "tap", "frameId": frame["id"], "x": 2, "y": 0 }),
        json!({ "kind": "fold", "angle": 181 }),
        json!({ "kind": "fold" }),
        json!({ "kind": "text", "text": "" }),
    ] {
        assert!(
            run(&mcp, "t", "control_device", bad.clone()).is_err(),
            "{bad}"
        );
    }

    // A valid fold reaches the device, which has no hinge.
    let fold = json!({ "kind": "fold", "angle": 90 });
    let error = run(&mcp, "t", "control_device", fold).unwrap_err();
    assert_eq!(
        error,
        "Refresh and attach to a host that supports this control."
    );

    let error = run(&mcp, "t", "inspect_device", json!({})).unwrap_err();
    assert_eq!(error, "Device inspection is unavailable.");
}

#[test]
fn a_screenshot_reaches_the_model_as_an_image() {
    let _frames = FRAME_TESTS.lock().unwrap_or_else(|p| p.into_inner());
    let (_dir, mcp) = host(vec![phone()]);
    run(&mcp, "t", "open_device", json!({ "deviceId": "phone" })).unwrap();
    let call = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": "poracode_read", "arguments": { "operation": "screenshot_device" } },
    });

    let reply = mcp.handle_jsonrpc_message(&call, &caller("t")).unwrap();

    let content = &reply["result"]["content"];
    let frame: Value = serde_json::from_str(content[0]["text"].as_str().unwrap()).unwrap();
    assert!(frame["id"].is_string());
    assert!(frame.get("base64").is_none());
    assert_eq!(content[1]["type"], "image");
    assert_eq!(content[1]["mimeType"], "image/jpeg");
    assert!(!content[1]["data"].as_str().unwrap().is_empty());
}

#[test]
fn only_one_agent_controls_a_device_and_holds_one_at_a_time() {
    let (_dir, mcp) = host(vec![phone(), mock("tablet", "android", "running")]);
    let open = |thread: &str, args: Value| run(&mcp, thread, "open_device", args);

    open("t", json!({ "deviceId": "phone" })).unwrap();
    let error = open("u", json!({ "deviceId": "phone" })).unwrap_err();
    assert_eq!(error, "Another client controls this device.");
    // Watching does not compete for control.
    let watching = open("u", json!({ "deviceId": "phone", "access": "view" })).unwrap();
    assert_eq!(watching["access"], "view");
    let error = run(&mcp, "u", "control_device", json!({ "kind": "start" })).unwrap_err();
    assert_eq!(error, "The user granted agent viewing only.");

    // Moving to another device releases the first one for others.
    open("t", json!({ "deviceId": "tablet" })).unwrap();
    let taken = open("u", json!({ "deviceId": "phone" })).unwrap();
    assert_eq!(taken["access"], "control");

    let error = open("t", json!({ "deviceId": "missing" })).unwrap_err();
    assert!(error.starts_with("Unknown device."), "{error}");
}

#[test]
fn a_stopped_device_is_started_and_a_failed_start_releases_it() {
    let _frames = FRAME_TESTS.lock().unwrap_or_else(|p| p.into_inner());
    let (_dir, mcp) = host(vec![
        mock("phone", "android", "stopped"),
        // Not a simulator id, so starting it fails.
        mock("broken", "ios", "stopped"),
    ]);
    let error = run(&mcp, "t", "open_device", json!({ "deviceId": "broken" })).unwrap_err();
    assert_eq!(error, "Simulator start is unavailable.");
    let error = run(&mcp, "t", "screenshot_device", json!({})).unwrap_err();
    assert!(error.starts_with("Attach a device"), "{error}");
    let taken = run(
        &mcp,
        "u",
        "open_device",
        json!({ "deviceId": "broken", "access": "view" }),
    );
    assert!(taken.is_ok(), "{taken:?}");

    let session = run(&mcp, "t", "open_device", json!({ "deviceId": "phone" })).unwrap();
    assert_eq!(session["access"], "control");
}

#[test]
fn a_caller_must_own_its_thread_and_have_the_plugin() {
    let _frames = FRAME_TESTS.lock().unwrap_or_else(|p| p.into_inner());
    let (_dir, mcp) = host(vec![phone()]);
    let claimed = McpThreadIdentity {
        thread_id: Some("t".to_owned()),
        ..McpThreadIdentity::default()
    };
    for identity in [claimed, McpThreadIdentity::default(), caller("missing")] {
        let result = mcp.dispatch_tool("list_devices", &json!({}), &identity);
        assert!(result.is_err(), "{identity:?}");
    }

    let open = json!({ "deviceId": "phone" });
    seed_thread(
        &mcp,
        "off",
        json!({ "config": { "pluginOverrides": { "devices": false } } }),
    );
    let error = run(&mcp, "off", "open_device", open.clone()).unwrap_err();
    assert_eq!(error, PLUGIN_DISABLED);

    run(&mcp, "t", "open_device", open.clone()).unwrap();
    mcp.settings
        .edit_field("installedPlugins", |_| {
            Ok(json!({ "devices": { "enabled": false } }))
        })
        .unwrap();
    for name in ["list_devices", "screenshot_device"] {
        assert_eq!(
            run(&mcp, "t", name, json!({})).unwrap_err(),
            PLUGIN_DISABLED
        );
    }
    // A thread's own switch outranks the global one.
    seed_thread(
        &mcp,
        "on",
        json!({ "config": { "pluginOverrides": { "devices": true } } }),
    );
    assert!(run(&mcp, "on", "list_devices", json!({})).is_ok());
}

#[test]
fn a_host_without_a_device_workspace_says_so() {
    let (_dir, mcp) = test_mcp();
    let error = mcp
        .dispatch_tool("list_devices", &json!({}), &caller("t"))
        .unwrap_err();
    assert_eq!(error, "Device workspace is unavailable on this host.");
}
