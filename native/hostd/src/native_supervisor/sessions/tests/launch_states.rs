use super::*;

fn statuses(h: &Harness) -> Vec<String> {
    h.drain_events()
        .iter()
        .filter(|event| event["type"] == "thread-state")
        .filter_map(|event| event["status"].as_str().map(str::to_owned))
        .collect()
}

#[test]
fn a_launch_with_a_message_goes_straight_to_work() {
    let h = Harness::new(Vec::new());
    h.service
        .dispatch("startThread", &gui_start_payload("t", "codex", "hello"))
        .expect("start");
    let seen = statuses(&h);
    assert!(!seen.iter().any(|status| status == "idle"), "{seen:?}");
    assert_eq!(seen.last().map(String::as_str), Some("working"));
}

#[test]
fn a_launch_without_a_message_is_idle_once_open() {
    let h = Harness::new(Vec::new());
    h.service
        .dispatch("startThread", &gui_start_payload("t", "codex", ""))
        .expect("start");
    assert_eq!(statuses(&h).last().map(String::as_str), Some("idle"));
}

#[test]
fn a_chat_shows_its_message_and_works_while_the_agent_opens() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch("startThread", &gui_start_payload("t", "mock-acp", "hello"))
        .expect("start");
    let seen: Vec<_> = h
        .drain_events()
        .iter()
        .flat_map(|event| match event["events"].as_array() {
            Some(events) => events.clone(),
            None => vec![event.clone()],
        })
        .filter_map(|event| match event["type"].as_str()? {
            "item.started" => Some(format!(
                "{} {}",
                event["itemType"].as_str()?,
                event["itemId"].as_str()?
            )),
            "thread-state" => event["status"].as_str().map(str::to_owned),
            _ => None,
        })
        .collect();
    assert_eq!(seen[1..], ["working", &seen[0], "working"], "{seen:?}");
    assert!(seen[0].starts_with("user_message "), "{seen:?}");
}

#[test]
fn a_command_that_runs_no_turn_does_not_show_one() {
    let h = Harness::new(Vec::new());
    h.service
        .dispatch("startThread", &gui_start_payload("t", "codex", "/goal"))
        .expect("start");
    let seen = statuses(&h);
    assert!(!seen.iter().any(|status| status == "working"), "{seen:?}");
}

/// The last state of `thread` after the host closed.
fn state_after_closing(h: &Harness, thread: &str) -> Value {
    h.drain_events();
    h.service.clean_shutdown();
    h.drain_events()
        .into_iter()
        .rfind(|event| event["type"] == "thread-state" && event["threadId"] == thread)
        .expect("thread state")
}

#[test]
fn a_turn_cut_off_by_closing_the_host_can_be_picked_up_again() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    for (thread, prompt) in [("busy", "hello"), ("quiet", "")] {
        h.service
            .dispatch(
                "startThread",
                &gui_start_payload(thread, "mock-acp", prompt),
            )
            .expect("start");
    }
    let quiet = lock_unpoisoned(&h.service.inner.state).sessions["quiet"].turn_cut_off();
    assert!(!quiet);
    let state = state_after_closing(&h, "busy");
    assert_eq!(state["status"], "inactive");
    assert_eq!(state["interruptedTurn"], "restart");
}

#[test]
fn a_turn_the_user_stopped_is_not_offered_again() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch("startThread", &gui_start_payload("t", "mock-acp", "hello"))
        .expect("start");
    h.service
        .dispatch("interruptThread", &json!({"threadId":"t"}))
        .expect("stop");
    assert!(
        state_after_closing(&h, "t")
            .get("interruptedTurn")
            .is_none()
    );
}
