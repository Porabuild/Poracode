//! A launch that never ran a turn is refused definitely and leaves the thread
//! in `error`.

use super::*;

fn thread_states(events: &[Value], thread_id: &str) -> Vec<Value> {
    events
        .iter()
        .filter(|event| event["type"] == "thread-state" && event["threadId"] == thread_id)
        .cloned()
        .collect()
}

fn runtime_errors(events: &[Value]) -> Vec<String> {
    events
        .iter()
        .filter_map(|batch| batch["events"].as_array())
        .flatten()
        .filter(|event| event["type"] == "error")
        .filter_map(|event| event["message"].as_str().map(str::to_owned))
        .collect()
}

fn terminal_payload(h: &Harness, thread_id: &str) -> Value {
    json!({
        "threadId": thread_id,
        "projectLocation": { "kind": "posix", "path": h._dir.path() },
        "agentKind": "mock-cli",
        "presentationMode": "terminal",
        "commandOverride": h._dir.path().join("no-such-agent").to_string_lossy(),
        "config": { "model": "auto" },
        "prompt": "hello",
        "initialSize": { "cols": 90, "rows": 25 }
    })
}

#[test]
fn a_terminal_agent_that_cannot_be_spawned_fails_definitely() {
    let h = Harness::new(Vec::new());
    let result = h
        .service
        .dispatch_thread_command("startThread", &terminal_payload(&h, "term"));
    let Err(ThreadCommandError::LaunchFailed(message)) = result else {
        panic!("a launch that never spawned is definite");
    };
    let events = h.drain_events();
    let last = thread_states(&events, "term").pop().expect("thread state");
    assert_eq!(last["status"], "error");
    assert_eq!(last["errorMessage"], json!(message));
    // A terminal has no transcript to put a row into.
    assert!(runtime_errors(&events).is_empty());
}

#[test]
fn a_failed_first_chat_launch_leaves_an_error_row_that_can_be_retried() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    *lock_unpoisoned(&h.backend.open_error) = Some("sign in required".to_owned());
    let result = h.service.dispatch_thread_command(
        "startThread",
        &gui_start_payload("chat", "mock-acp", "hello"),
    );
    assert!(matches!(result, Err(ThreadCommandError::LaunchFailed(_))));
    let events = h.drain_events();
    assert_eq!(runtime_errors(&events), ["sign in required"]);
    let mut states = thread_states(&events, "chat");
    assert_eq!(states.len(), 2);
    assert_eq!(states.remove(0)["status"], "working");
    assert_eq!(states[0]["status"], "error");
    assert_eq!(states[0]["attention"], "error");
    assert_eq!(states[0]["errorMessage"], "sign in required");
    assert_eq!(states[0]["canResumeWithConfig"], true);
    assert_eq!(states[0]["interruptedTurn"], "error");
    assert_eq!(states[0]["forceCloseActiveTurn"], true);
}

#[test]
fn a_refused_start_at_the_session_limit_ends_the_thread_in_error() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.db.update_shared_settings(
        &json!({"hostResourceAdmission": {"maxActiveAgentSessions": 1}}),
        None,
        &h.events,
    )
    .expect("settings");
    h.service
        .dispatch("startThread", &gui_start_payload("first", "mock-acp", ""))
        .expect("first");
    h.drain_events();
    let result = h.service.dispatch_thread_command(
        "startThread",
        &gui_start_payload("second", "mock-acp", "hello"),
    );
    let Err(ThreadCommandError::Other(message)) = result else {
        panic!("admission keeps its own code");
    };
    assert!(message.starts_with("host_resource_busy:"), "{message}");
    let states = thread_states(&h.drain_events(), "second");
    assert_eq!(states[0]["status"], "error");
    assert_eq!(
        states[0]["errorMessage"],
        "Active agent session limit (1) reached."
    );
}

#[test]
fn a_thread_that_is_already_starting_is_not_marked_failed() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    let (_pending, _) = h.service.admit_agent_start("chat", "/tmp").expect("admit");
    let result = h.service.dispatch_thread_command(
        "startThread",
        &gui_start_payload("chat", "mock-acp", "hello"),
    );
    assert!(matches!(result, Err(ThreadCommandError::Other(_))));
    assert!(thread_states(&h.drain_events(), "chat").is_empty());
}

#[test]
fn a_definite_reopen_failure_stays_definite() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    *lock_unpoisoned(&h.backend.open_error) = Some("sign in required".to_owned());
    let result = h.service.dispatch_thread_command(
        "ensureThreadRunning",
        &gui_start_payload("chat", "mock-acp", ""),
    );
    assert!(matches!(result, Err(ThreadCommandError::LaunchFailed(_))));
}

/// The runtime events of `thread_id` in order, without their batches.
fn runtime_events(events: &[Value], thread_id: &str) -> Vec<Value> {
    events
        .iter()
        .filter(|event| event["threadId"] == thread_id)
        .filter_map(|event| event["events"].as_array())
        .flatten()
        .cloned()
        .collect()
}

#[test]
fn a_chat_keeps_the_message_of_a_start_that_failed() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    *lock_unpoisoned(&h.backend.open_error) = Some("sign in required".to_owned());
    let mut payload = gui_start_payload("chat", "mock-acp", "hello");
    payload["userMessageItemId"] = json!("user-1");
    let _ = h.service.dispatch_thread_command("startThread", &payload);
    let events = runtime_events(&h.drain_events(), "chat");
    let kinds: Vec<_> = events
        .iter()
        .map(|event| (event["type"].as_str().unwrap_or(""), &event["itemId"]))
        .collect();
    let message = json!("user-1");
    assert_eq!(
        kinds,
        [
            ("item.started", &message),
            ("item.completed", &message),
            ("error", &Value::Null)
        ]
    );
    assert_eq!(events[0]["itemType"], "user_message");
    assert_eq!(events[0]["payload"]["content"][0]["text"], "hello");
    assert_eq!(events[0]["payload"]["model"], "test-model");
}

#[test]
fn a_message_refused_before_the_agent_opens_is_kept_too() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.db.update_shared_settings(
        &json!({"hostResourceAdmission": {"maxActiveAgentSessions": 1}}),
        None,
        &h.events,
    )
    .expect("settings");
    for (thread, prompt) in [("first", ""), ("second", "hello")] {
        let _ = h.service.dispatch_thread_command(
            "startThread",
            &gui_start_payload(thread, "mock-acp", prompt),
        );
    }
    let events = runtime_events(&h.drain_events(), "second");
    let started: Vec<_> = events
        .iter()
        .filter(|event| event["type"] == "item.started")
        .collect();
    assert_eq!(started.len(), 1, "{events:?}");
    assert_eq!(started[0]["payload"]["content"][0]["text"], "hello");
}
