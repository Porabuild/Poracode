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
