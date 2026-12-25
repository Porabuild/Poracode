#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;
use crate::durable::schedule_launch::tests::launching;

const AT: &str = "2026-01-01T00:00:00.000Z";

fn thread() -> Value {
    json!({"id": "t1", "projectId": "p1", "worktreePath": "/wt/a", "worktreeBranch": "feat-a"})
}

fn envelope(events: Value) -> Value {
    json!({"type": "thread-runtime-events", "threadId": "t1", "events": events})
}

fn started(item: &str, item_type: &str, payload: Value) -> Value {
    json!({"type": "item.started", "threadId": "t1", "itemId": item,
        "itemType": item_type, "payload": payload})
}

fn completed(item: &str, payload: Value) -> Value {
    json!({"type": "item.completed", "threadId": "t1", "itemId": item, "payload": payload})
}

fn command(item: &str, command: &str, done: Value) -> [Value; 2] {
    let running = json!({"command": command, "status": "running"});
    [
        started(item, "command_execution", running),
        completed(item, done),
    ]
}

/// What a thread's events report once their window closes.
fn reported(thread: &Value, events: &[Value]) -> Vec<Value> {
    let mut pending = PendingItems::default();
    let mut batches = Batches::default();
    let now = Instant::now();
    for event in events {
        for (_, activities) in pending.observe(event) {
            batches.add(thread, activities, now);
        }
    }
    assert!(
        batches
            .take_due(now + DEBOUNCE - Duration::from_millis(1))
            .is_empty()
    );
    batches.take_due(now + DEBOUNCE)
}

fn push_event() -> Value {
    json!({"type": "remote-forge-activity", "projectId": "p1", "threadId": "t1",
        "worktreePath": "/wt/a", "branch": "feat-a", "action": "push"})
}

#[test]
fn a_successful_command_is_reported_once_its_window_closes() {
    let done = json!({"exitCode": 0, "status": "success"});
    let events = envelope(json!(command(
        "i1",
        "git add -A && git push -u origin HEAD",
        done
    )));
    assert_eq!(reported(&thread(), &[events]), [push_event()]);
}

#[test]
fn a_burst_in_one_checkout_is_one_event_naming_the_first_named_branch() {
    let mut events = command("i1", "git push", json!({})).to_vec();
    events.extend(command(
        "i2",
        "gh pr create --head feat-b --fill",
        json!({}),
    ));
    events.extend(command("i3", "gh pr merge --auto", json!({})));
    let mut expected = push_event();
    expected["action"] = json!("auto-merge");
    expected["branch"] = json!("feat-b");
    assert_eq!(reported(&thread(), &[envelope(json!(events))]), [expected]);
}

#[test]
fn failed_unknown_and_home_activity_is_not_reported() {
    for done in [
        json!({"exitCode": 1, "status": "success"}),
        json!({"exitCode": 0, "status": "error"}),
    ] {
        let events = envelope(json!(command("i1", "git push", done)));
        assert!(reported(&thread(), &[events]).is_empty());
    }
    let events = envelope(json!(command("i1", "git push", json!({}))));
    assert!(reported(&Value::Null, std::slice::from_ref(&events)).is_empty());
    let mut home = thread();
    home["projectId"] = json!(HOME_PROJECT_ID);
    assert!(reported(&home, &[events]).is_empty());
    let never_started = envelope(json!([completed("i1", json!({"command": "git push"}))]));
    assert!(reported(&thread(), &[never_started]).is_empty());
}

#[test]
fn an_item_is_judged_on_everything_its_events_carried() {
    let events = envelope(json!([
        started("i1", "tool_call", json!({"title": "Run command"})),
        {"type": "item.updated", "threadId": "t1", "itemId": "i1",
            "payload": {"name": "bash", "kind": "execute", "args": {"command": "git push"}}},
        completed("i1", json!({"status": "success"})),
    ]));
    assert_eq!(reported(&thread(), &[events]), [push_event()]);
}

#[test]
fn forge_tool_calls_are_reported_from_every_tool_item_type() {
    for item_type in ["tool_call", "mcp_tool_call", "dynamic_tool_call"] {
        let events = json!({"type": "thread-runtime-events-multi", "batches": [{
            "threadId": "t1",
            "events": [
                started("i1", item_type, json!({"name": "mcp__github__create_pull_request"})),
                completed("i1", json!({"status": "success"})),
            ],
        }]});
        let mut expected = push_event();
        expected["action"] = json!("create");
        assert_eq!(reported(&thread(), &[events]), [expected], "{item_type}");
    }
    let ordinary = envelope(json!([
        started("i1", "tool_call", json!({"name": "mcp__fs__read_file"})),
        completed("i1", json!({"status": "success"})),
    ]));
    assert!(reported(&thread(), &[ordinary]).is_empty());
}

#[test]
fn a_thread_that_exits_drops_its_unfinished_items() {
    let [start, done] = command("i1", "git push", json!({}));
    let exited = json!({"type": "thread-exited", "threadId": "t1", "exitCode": 0});
    let events = [envelope(json!([start])), exited, envelope(json!([done]))];
    assert!(reported(&thread(), &events).is_empty());
}

#[test]
fn unfinished_items_are_bounded_by_dropping_the_oldest() {
    let mut pending = PendingItems::default();
    for item in 0..=MAX_PENDING_ITEMS {
        let start = started(
            &item.to_string(),
            "command_execution",
            json!({"command": "git push"}),
        );
        pending.observe(&envelope(json!([start])));
    }
    assert_eq!(pending.items.len(), MAX_PENDING_ITEMS);
    let finish = |item: &str| envelope(json!([completed(item, json!({}))]));
    assert!(pending.observe(&finish("0")).is_empty());
    assert_eq!(pending.observe(&finish("1")).len(), 1);
}

#[test]
fn the_host_publishes_activity_it_observes_on_the_bus() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (svc, _lease, _requests) = launching(dir.path(), |_| Ok(json!({})));
    svc.db
        .upsert_project(
            &json!({"id": "p1", "name": "P",
                "location": {"kind": "posix", "path": "/repo"}, "createdAt": AT}),
            0,
            &svc.events,
        )
        .expect("project");
    let mut row = json!({
        "title": "T", "agentKind": "codex", "config": {}, "status": "idle",
        "attention": "none", "canResumeWithConfig": false, "archived": false,
        "done": false, "starred": false, "presentationMode": "gui",
        "createdAt": AT, "updatedAt": AT
    });
    for (key, value) in thread().as_object().into_iter().flatten() {
        row[key] = value.clone();
    }
    svc.db.upsert_thread(&row, 0, &svc.events).expect("thread");
    let (_, events) = svc.events.subscribe_v3(false);
    svc.start_background_loops().expect("background loops");

    svc.events
        .publish(envelope(json!(command("i1", "git push", json!({})))));

    let published = loop {
        let message = events
            .recv_timeout(Duration::from_secs(30))
            .expect("forge activity");
        if let BusMessage::Shared(_, event) = message
            && event["type"] == "remote-forge-activity"
        {
            break event;
        }
    };
    assert_eq!(*published, push_event());
    // Joins every worker, so this hangs if the observer outlives the host.
    svc.shutdown();
}
