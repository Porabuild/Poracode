//! Chat turns: steering, queued follow-ups and failed deliveries.

use super::*;

/// A GUI thread with a stored row, so its transcript is persisted.
fn chat(h: &Harness, id: &str) -> Arc<MockProviderHandle> {
    h.db.upsert_project(
        &json!({"id":"p", "name":"Project", "location":{"kind":"posix","path":"/tmp"}, "createdAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("project");
    h.db.upsert_thread(
        &json!({"id":id, "projectId":"p", "title":"Thread", "agentKind":"mock-acp", "config":{}, "status":"idle", "attention":"none", "createdAt":"2026-01-01T00:00:00.000Z", "updatedAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("thread");
    h.service
        .dispatch("startThread", &gui_start_payload(id, "mock-acp", "first"))
        .expect("start");
    h.backend.latest_handle()
}

fn harness() -> Harness {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    lock_unpoisoned(&h.backend.next_state).lane = RuntimeLane::Acp;
    h
}

fn send(h: &Harness, method: &str, id: &str, prompt: &str) {
    h.service
        .dispatch(
            method,
            &json!({"threadId":id, "prompt":prompt, "config":{}}),
        )
        .expect(method);
}

/// Transcript rows as `(type, user text or item id)`.
fn transcript(h: &Harness, id: &str) -> Vec<(String, String)> {
    h.service.flush_runtime_events(id);
    let history = h.db.thread_history(id).expect("history").expect("thread");
    history["items"]
        .as_array()
        .expect("items")
        .iter()
        .map(|item| {
            let payload: Value =
                serde_json::from_str(item["payload"].as_str().unwrap_or("null")).expect("payload");
            let text = payload["content"][0]["text"]
                .as_str()
                .or_else(|| item["item_id"].as_str())
                .unwrap_or_default();
            (
                item["type"].as_str().unwrap_or_default().to_owned(),
                text.to_owned(),
            )
        })
        .collect()
}

fn user_rows(h: &Harness, id: &str) -> Vec<String> {
    transcript(h, id)
        .into_iter()
        .filter_map(|(kind, text)| (kind == "user_message").then_some(text))
        .collect()
}

#[test]
fn native_steer_paints_the_message_once_and_above_the_reply() {
    for method in ["sendThreadInput", "setPendingSteer"] {
        let h = harness();
        lock_unpoisoned(&h.backend.next_state).supports_native_steer = true;
        let handle = chat(&h, "t");
        send(&h, method, "t", "steer");
        assert_eq!(
            transcript(&h, "t"),
            [
                ("user_message".to_owned(), "first".to_owned()),
                ("user_message".to_owned(), "steer".to_owned()),
                ("assistant_message".to_owned(), "reply-steer".to_owned()),
            ],
            "{method}"
        );
        assert!(handle.sink.take_message_boundary(), "{method}");
        assert!(!handle.sink.take_message_boundary(), "{method}");
        assert!(
            !handle
                .calls()
                .iter()
                .any(|call| matches!(call, RecordedCall::Interrupt { .. })),
            "{method}"
        );
    }
}

#[test]
fn steering_a_queued_follow_up_paints_it_once() {
    let h = harness();
    lock_unpoisoned(&h.backend.next_state).supports_native_steer = true;
    chat(&h, "t");
    send(&h, "queueThreadFollowUp", "t", "queued");
    let queue = h
        .service
        .dispatch("getThreadFollowUpQueue", &json!({"threadId":"t"}))
        .expect("queue");
    h.service
        .dispatch(
            "steerQueuedThreadFollowUp",
            &json!({"threadId":"t", "id":queue["items"][0]["id"]}),
        )
        .expect("steer");
    assert_eq!(user_rows(&h, "t"), ["first", "queued"]);
}

#[test]
fn a_rejected_native_steer_is_delivered_next_without_a_second_row() {
    let h = harness();
    {
        let mut next = lock_unpoisoned(&h.backend.next_state);
        next.supports_native_steer = true;
        next.fail_steer = Some("no active turn".to_owned());
    }
    let handle = chat(&h, "t");
    send(&h, "sendThreadInput", "t", "steer");
    let turn = lock_unpoisoned(&h.service.inner.state).sessions["t"]
        .active_turn_id
        .clone()
        .expect("turn");
    handle.sink.on_turn_completed(&turn, Some("cancelled"));
    assert_eq!(user_rows(&h, "t"), ["first", "steer"]);
    assert!(
        handle.calls().iter().any(
            |call| matches!(call, RecordedCall::StartTurn { prompt, .. } if prompt == "steer")
        )
    );
}

fn queue(h: &Harness, id: &str) -> Value {
    h.service
        .dispatch("getThreadFollowUpQueue", &json!({"threadId":id}))
        .expect("queue")
}

fn queued_prompts(h: &Harness, id: &str) -> Vec<String> {
    queue(h, id)["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item["prompt"].as_str().map(str::to_owned))
        .collect()
}

fn finish_turn(h: &Harness, id: &str, handle: &MockProviderHandle, state: &str) {
    let turn = lock_unpoisoned(&h.service.inner.state).sessions[id]
        .active_turn_id
        .clone()
        .unwrap_or_else(|| "done".to_owned());
    handle.sink.on_turn_completed(&turn, Some(state));
}

fn started(handle: &MockProviderHandle) -> Vec<String> {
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
fn a_follow_up_that_cannot_be_delivered_returns_to_the_head_and_waits() {
    let h = harness();
    let handle = chat(&h, "t");
    send(&h, "queueThreadFollowUp", "t", "one");
    send(&h, "queueThreadFollowUp", "t", "two");
    lock_unpoisoned(&handle.state).fail_start_turn = Some("rejected".to_owned());
    finish_turn(&h, "t", &handle, "completed");

    assert_eq!(queued_prompts(&h, "t"), ["one", "two"]);
    assert_eq!(queue(&h, "t")["paused"], true);
    assert_eq!(started(&handle), ["first", "one"]);

    lock_unpoisoned(&handle.state).fail_start_turn = None;
    h.service
        .dispatch("resumeThreadFollowUps", &json!({"threadId":"t"}))
        .expect("resume");
    assert_eq!(started(&handle), ["first", "one", "one"]);
    assert_eq!(queued_prompts(&h, "t"), ["two"]);
    assert_eq!(user_rows(&h, "t"), ["first", "one"]);
}

#[test]
fn a_staged_message_that_cannot_be_delivered_is_queued() {
    let h = harness();
    let handle = chat(&h, "t");
    send(&h, "setPendingSteer", "t", "steer");
    lock_unpoisoned(&handle.state).fail_start_turn = Some("rejected".to_owned());
    finish_turn(&h, "t", &handle, "cancelled");

    assert_eq!(queued_prompts(&h, "t"), ["steer"]);
    assert_eq!(queue(&h, "t")["paused"], true);
}

#[test]
fn a_provider_failure_pauses_the_queue_but_a_steer_cancel_does_not() {
    for failure in [
        json!({"type":"error", "message":"quota"}),
        json!({"type":"turn.completed", "state":"failed"}),
        json!({"type":"turn.completed", "state":"cancelled"}),
    ] {
        let h = harness();
        let handle = chat(&h, "t");
        send(&h, "queueThreadFollowUp", "t", "one");
        handle.sink.on_runtime_event(failure.clone());
        assert_eq!(queue(&h, "t")["paused"], true, "{failure}");
    }

    let h = harness();
    let handle = chat(&h, "t");
    send(&h, "queueThreadFollowUp", "t", "one");
    send(&h, "setPendingSteer", "t", "steer");
    handle
        .sink
        .on_runtime_event(json!({"type":"turn.completed", "state":"cancelled"}));
    assert_eq!(queue(&h, "t")["paused"], false);
}

#[test]
fn a_provider_exit_keeps_the_queue_paused() {
    let h = harness();
    let handle = chat(&h, "t");
    send(&h, "queueThreadFollowUp", "t", "one");
    handle.sink.on_exit(Some(1), Some("crashed"));
    assert_eq!(queued_prompts(&h, "t"), ["one"]);
    assert_eq!(queue(&h, "t")["paused"], true);
}

#[test]
fn a_queued_turn_carries_the_context_it_was_sent_with() {
    let h = harness();
    let handle = chat(&h, "t");
    h.service
        .dispatch(
            "queueThreadFollowUp",
            &json!({"threadId":"t", "prompt":"look", "config":{}, "clientContext":{"browserFocus":{"activeTab":{"tabId":7}}}}),
        )
        .expect("queue");
    finish_turn(&h, "t", &handle, "completed");

    let delivered = started(&handle).pop().expect("turn");
    assert!(
        delivered.starts_with("look\n\n[client context]"),
        "{delivered}"
    );
    assert!(delivered.contains("- tab_id: 7"));
    assert_eq!(user_rows(&h, "t"), ["first", "look"]);
}
