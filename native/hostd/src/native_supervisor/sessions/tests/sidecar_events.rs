//! Canonical events forwarded by the Node sidecar, through the host bridge
//! into thread state and storage.

use super::turns::{chat, harness};
use super::*;
use crate::native_supervisor::providers::SidecarBridgeSink;
use crate::native_supervisor::sidecar_host::SidecarSessionSink;

/// A running chat and the bridge its sidecar session would report to.
fn sidecar_chat(h: &Harness) -> (Arc<SidecarBridgeSink>, Arc<MockProviderHandle>, String) {
    let handle = chat(h, "t");
    let turn = handle
        .calls()
        .into_iter()
        .find_map(|call| match call {
            RecordedCall::StartTurn { turn_id, .. } => Some(turn_id),
            _ => None,
        })
        .expect("first turn");
    let bridge = SidecarBridgeSink::new("t", Arc::clone(&handle.sink));
    forward(&bridge, json!({"type":"turn.started","turnId":turn}));
    (bridge, handle, turn)
}

fn forward(bridge: &SidecarBridgeSink, event: Value) {
    bridge.on_runtime_event("sidecar-session", event);
}

fn item(bridge: &SidecarBridgeSink, id: &str, kind: &str, parent: Option<&str>, payload: Value) {
    let mut event = json!({"type":"item.started","threadId":"thread","itemId":id,
        "itemType":kind,"payload":payload});
    if let Some(parent) = parent {
        event["parentItemId"] = json!(parent);
    }
    forward(bridge, event);
}

fn complete(bridge: &SidecarBridgeSink, id: &str) {
    forward(bridge, json!({"type":"item.completed","itemId":id}));
}

fn text(bridge: &SidecarBridgeSink, id: &str, delta: &str) {
    forward(
        bridge,
        json!({"type":"content.delta","itemId":id,"stream":"assistant_text","delta":delta}),
    );
}

fn rows(h: &Harness) -> Vec<Value> {
    h.service.flush_runtime_events("t");
    let history = h.db.thread_history("t").expect("history").expect("thread");
    history["items"].as_array().expect("items").clone()
}

fn row<'a>(rows: &'a [Value], id: &str) -> &'a Value {
    rows.iter()
        .find(|row| row["item_id"] == id)
        .unwrap_or_else(|| panic!("missing item {id}: {rows:#?}"))
}

fn answer(row: &Value) -> String {
    let streams = match &row["streams"] {
        Value::String(raw) => serde_json::from_str(raw).expect("streams"),
        streams => streams.clone(),
    };
    streams["assistant_text"]
        .as_str()
        .unwrap_or_default()
        .to_owned()
}

fn status(h: &Harness) -> Value {
    h.service.thread_snapshot("t").expect("session")["status"].clone()
}

#[test]
fn item_kinds_and_sub_agents_are_stored_as_the_provider_reported_them() {
    let h = harness();
    let (bridge, _, _) = sidecar_chat(&h);
    let kinds = [
        "command_execution",
        "file_change",
        "web_search",
        "mcp_tool_call",
        "plan",
        "goal",
    ];
    for kind in kinds {
        item(&bridge, kind, kind, None, json!({"status":"success"}));
        complete(&bridge, kind);
    }
    item(
        &bridge,
        "compaction",
        "tool_call",
        None,
        json!({"name":"ContextCompaction"}),
    );
    complete(&bridge, "compaction");
    item(
        &bridge,
        "agent",
        "tool_call",
        None,
        json!({"name":"Agent","status":"running"}),
    );
    item(
        &bridge,
        "child",
        "assistant_message",
        Some("agent"),
        json!({}),
    );
    text(&bridge, "child", "child prose");
    complete(&bridge, "child");
    item(&bridge, "answer", "assistant_message", None, json!({}));
    text(&bridge, "answer", "parent answer");
    complete(&bridge, "answer");
    complete(&bridge, "agent");

    let rows = rows(&h);
    for kind in kinds {
        assert_eq!(row(&rows, kind)["type"], kind);
    }
    assert_eq!(row(&rows, "compaction")["type"], "tool_call");
    assert_eq!(row(&rows, "child")["parent_item_id"], "agent");
    assert_eq!(answer(row(&rows, "child")), "child prose");
    assert!(row(&rows, "answer")["parent_item_id"].is_null());
    assert_eq!(answer(row(&rows, "answer")), "parent answer");
}

#[test]
fn a_turn_the_provider_starts_is_tracked_until_it_ends() {
    let h = harness();
    let (bridge, handle, turn) = sidecar_chat(&h);
    forward(
        &bridge,
        json!({"type":"turn.completed","turnId":turn,"state":"completed"}),
    );
    bridge.on_turn_completed("sidecar-session", &turn, Some("end_turn"));
    assert_eq!(status(&h), "idle");
    h.drain_events();

    forward(
        &bridge,
        json!({"type":"background_tasks.changed","tasks":[{"taskId":"bg"}]}),
    );
    assert_eq!(
        h.service.read_thread_background_tasks("t"),
        [json!({"taskId":"bg"})]
    );
    forward(&bridge, json!({"type":"turn.started","turnId":"own-turn"}));
    assert_eq!(status(&h), "working");
    item(&bridge, "wake", "assistant_message", None, json!({}));
    text(&bridge, "wake", "the build finished");
    forward(
        &bridge,
        json!({"type":"request.opened","requestId":"r","requestType":"tool_call_approval"}),
    );
    assert_eq!(status(&h), "needs_approval");
    forward(&bridge, json!({"type":"request.resolved","requestId":"r"}));
    assert_eq!(status(&h), "working");

    h.service
        .dispatch("interruptThread", &json!({"threadId":"t"}))
        .expect("interrupt");
    assert!(handle.calls().iter().any(|call| matches!(
        call,
        RecordedCall::Interrupt { turn_id: Some(id) } if id == "own-turn"
    )));

    complete(&bridge, "wake");
    forward(
        &bridge,
        json!({"type":"turn.completed","turnId":"own-turn","state":"completed"}),
    );
    assert_eq!(status(&h), "idle");
    assert_eq!(answer(row(&rows(&h), "wake")), "the build finished");

    let published = h.drain_events();
    let states: Vec<_> = published
        .iter()
        .filter(|event| event["type"] == "thread-state")
        .map(|event| event["status"].as_str().unwrap_or_default())
        .collect();
    assert_eq!(states.first(), Some(&"working"), "{states:?}");
    assert_eq!(states.last(), Some(&"idle"), "{states:?}");
}

#[test]
fn a_turn_completes_once_whether_or_not_the_provider_said_so() {
    for provider_completes in [true, false] {
        let h = harness();
        let (bridge, _, turn) = sidecar_chat(&h);
        h.drain_events();
        if provider_completes {
            forward(
                &bridge,
                json!({"type":"turn.completed","turnId":turn,"state":"completed"}),
            );
        }
        bridge.on_turn_completed("sidecar-session", &turn, Some("end_turn"));
        h.service.flush_runtime_events("t");
        let completions = h
            .drain_events()
            .iter()
            .filter(|event| event["type"] == "thread-runtime-events")
            .flat_map(|event| event["events"].as_array().cloned().unwrap_or_default())
            .filter(|event| event["type"] == "turn.completed")
            .count();
        assert_eq!(completions, 1, "{provider_completes}");
        assert_eq!(status(&h), "idle");
    }
}

#[test]
fn losing_the_sidecar_fails_the_items_it_left_open() {
    let h = harness();
    let (bridge, _, _) = sidecar_chat(&h);
    item(
        &bridge,
        "done",
        "command_execution",
        None,
        json!({"status":"success"}),
    );
    complete(&bridge, "done");
    item(
        &bridge,
        "running",
        "command_execution",
        None,
        json!({"status":"running"}),
    );

    bridge.on_error(None, "sidecar_exited", "sidecar exited", true);

    let rows = rows(&h);
    for (id, expected) in [("done", "success"), ("running", "error")] {
        assert_eq!(row(&rows, id)["state"], "completed", "{id}");
        let payload: Value =
            serde_json::from_str(row(&rows, id)["payload"].as_str().expect("payload"))
                .expect("payload JSON");
        assert_eq!(payload["status"], expected, "{id}");
    }
}

/// A sidecar chat whose session reports when it has settled.
fn settling_chat(h: &Harness) -> (Arc<SidecarBridgeSink>, Arc<MockProviderHandle>, String) {
    lock_unpoisoned(&h.backend.next_state).reports_settled_status = true;
    sidecar_chat(h)
}

/// The end of a turn as the sidecar sends it.
fn end_turn(bridge: &SidecarBridgeSink, turn: &str, status: Option<&str>) {
    forward(
        bridge,
        json!({"type":"turn.completed","turnId":turn,"state":"completed"}),
    );
    if let Some(status) = status {
        bridge.on_session_status("sidecar-session", status, None, None);
    }
    bridge.on_turn_completed("sidecar-session", turn, Some("end_turn"));
}

fn started_prompts(handle: &MockProviderHandle) -> Vec<String> {
    handle
        .calls()
        .into_iter()
        .filter_map(|call| match call {
            RecordedCall::StartTurn { prompt, .. } => Some(prompt),
            _ => None,
        })
        .collect()
}

#[test]
fn a_thread_keeps_working_until_its_background_work_ends() {
    let h = harness();
    let (bridge, handle, turn) = settling_chat(&h);
    h.service
        .dispatch(
            "queueThreadFollowUp",
            &json!({"threadId":"t","prompt":"queued","config":{}}),
        )
        .expect("queue");

    end_turn(&bridge, &turn, None);
    assert_eq!(status(&h), "working");
    assert_eq!(started_prompts(&handle), ["first"]);

    bridge.on_session_status("sidecar-session", "idle", Some("none"), None);
    assert_eq!(started_prompts(&handle), ["first", "queued"]);
}

#[test]
fn a_message_sent_during_background_work_starts_a_turn() {
    for method in ["sendThreadInput", "setPendingSteer"] {
        let h = harness();
        let (bridge, handle, turn) = settling_chat(&h);
        end_turn(&bridge, &turn, None);

        h.service
            .dispatch(method, &json!({"threadId":"t","prompt":"next","config":{}}))
            .expect(method);

        assert_eq!(started_prompts(&handle), ["first", "next"], "{method}");
        assert_eq!(status(&h), "working", "{method}");
    }
}

#[test]
fn a_turn_without_a_provider_end_still_settles_the_thread() {
    for (reason, expected) in [("completed_without_turn", "idle"), ("failed", "error")] {
        let h = harness();
        let (bridge, _, turn) = settling_chat(&h);
        if expected == "error" {
            bridge.on_error(None, "turn_failed", "Not signed in.", false);
        }
        bridge.on_turn_completed("sidecar-session", &turn, Some(reason));

        let snapshot = h.service.thread_snapshot("t").expect("session");
        assert_eq!(snapshot["status"], expected, "{reason}");
        if expected == "error" {
            assert_eq!(snapshot["errorMessage"], "Not signed in.");
        }
    }
}
