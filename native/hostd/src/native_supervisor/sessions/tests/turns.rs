//! Chat turns: steering, queued follow-ups and failed deliveries.

use super::*;

/// A stored thread row, so the transcript is persisted.
fn stored_thread(h: &Harness, id: &str) {
    h.db.upsert_project(
        &json!({"id":"p", "name":"Project", "location":{"kind":"posix","path":"/tmp"}, "createdAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("project");
    h.db.upsert_thread(
        &json!({"id":id, "projectId":"p", "title":"Thread", "agentKind":"mock-acp", "config":{}, "status":"idle", "attention":"none", "createdAt":"2026-01-01T00:00:00.000Z", "updatedAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("thread");
}

/// A GUI thread with a stored row and one running turn.
pub(super) fn chat(h: &Harness, id: &str) -> Arc<MockProviderHandle> {
    stored_thread(h, id);
    h.service
        .dispatch("startThread", &gui_start_payload(id, "mock-acp", "first"))
        .expect("start");
    h.backend.latest_handle()
}

pub(super) fn harness() -> Harness {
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
fn a_steer_leaves_the_message_being_written_whole_when_the_provider_can() {
    let h = harness();
    {
        let mut next = lock_unpoisoned(&h.backend.next_state);
        next.supports_native_steer = true;
        next.steer_keeps_message = true;
    }
    let handle = chat(&h, "t");
    send(&h, "sendThreadInput", "t", "steer");
    assert_eq!(user_rows(&h, "t"), ["first", "steer"]);
    assert!(!handle.sink.take_message_boundary());
}

#[test]
fn a_steer_that_needs_a_new_process_stops_the_turn_and_starts_the_next() {
    let h = harness();
    {
        let mut next = lock_unpoisoned(&h.backend.next_state);
        next.supports_native_steer = true;
        next.needs_relaunch = true;
    }
    let handle = chat(&h, "t");
    send(&h, "sendThreadInput", "t", "steer");
    let turn = lock_unpoisoned(&h.service.inner.state).sessions["t"]
        .active_turn_id
        .clone()
        .expect("turn");
    let calls = handle.calls();
    assert!(
        !calls
            .iter()
            .any(|call| matches!(call, RecordedCall::SteerTurn { .. }))
    );
    assert!(
        calls
            .iter()
            .any(|call| matches!(call, RecordedCall::Interrupt { .. }))
    );
    handle.sink.on_turn_completed(&turn, Some("cancelled"));
    assert!(
        handle.calls().iter().any(
            |call| matches!(call, RecordedCall::StartTurn { prompt, .. } if prompt == "steer")
        )
    );
}

#[test]
fn acting_on_a_working_thread_moves_it_up_the_list() {
    for method in ["sendThreadInput", "setPendingSteer", "queueThreadFollowUp"] {
        let h = harness();
        lock_unpoisoned(&h.backend.next_state).supports_native_steer = true;
        chat(&h, "t");
        let updated_at = || {
            let thread =
                h.db.execute_op("read_thread", &json!({"id":"t"}))
                    .expect("read");
            thread["updatedAt"].as_str().expect("time").to_owned()
        };
        let before = updated_at();
        h.drain_events();
        std::thread::sleep(Duration::from_millis(5));
        send(&h, method, "t", "more");
        assert!(updated_at() > before, "{method}");
        let announced = h
            .drain_events()
            .iter()
            .filter(|event| event["type"] == "remote-threads-changed")
            .count();
        assert_eq!(announced, 1, "{method}");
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

/// What the provider was last given, whether it started or steered a turn.
fn last_delivered(handle: &MockProviderHandle) -> String {
    handle
        .calls()
        .into_iter()
        .filter_map(|call| match call {
            RecordedCall::StartTurn { prompt, .. } | RecordedCall::SteerTurn { prompt, .. } => {
                Some(prompt)
            }
            _ => None,
        })
        .next_back()
        .expect("delivered")
}

#[test]
fn only_a_command_of_the_session_goes_without_the_client_context() {
    // The send method, whether a turn is running, and whether it can be steered.
    let routes = [
        ("sendThreadInput", false, false),
        ("sendThreadInput", true, true),
        ("setPendingSteer", true, true),
        ("setPendingSteer", true, false),
        ("queueThreadFollowUp", true, false),
    ];
    for (method, running, steers) in routes {
        for (prompt, takes_context) in [
            ("/review this", true),
            ("/unlisted now", true),
            ("/compact", false),
        ] {
            let h = harness();
            lock_unpoisoned(&h.backend.next_state).supports_native_steer = steers;
            let handle = chat(&h, "t");
            handle
                .sink
                .on_slash_commands(json!([{"id":"compact"}, {"id":"review", "section":"skills"}]));
            if !running {
                finish_turn(&h, "t", &handle, "completed");
            }
            h.service
                .dispatch(
                    method,
                    &json!({"threadId":"t", "prompt":prompt, "config":{}, "clientContext":{"browserFocus":{"activeTab":{"tabId":7}}}}),
                )
                .expect(method);
            if running && !steers {
                let end = if method == "setPendingSteer" {
                    "cancelled"
                } else {
                    "completed"
                };
                finish_turn(&h, "t", &handle, end);
            }

            let delivered = last_delivered(&handle);
            let route = format!("{method} running={running} steers={steers}: {delivered}");
            if takes_context {
                assert!(
                    delivered.starts_with(&format!("{prompt}\n\n[client context]")),
                    "{route}"
                );
                assert!(delivered.contains("- tab_id: 7"), "{route}");
            } else {
                assert_eq!(delivered, prompt, "{route}");
            }
        }
    }
}

fn interrupt(h: &Harness, id: &str) {
    h.service
        .dispatch("interruptThread", &json!({"threadId":id}))
        .expect("interrupt");
}

fn closed(handle: &MockProviderHandle) -> bool {
    handle
        .calls()
        .iter()
        .any(|call| matches!(call, RecordedCall::Close))
}

fn set_deadline(h: &Harness, deadline: std::time::Duration) {
    lock_unpoisoned(&h.service.inner.state).interrupt_deadline = Some(deadline);
}

fn live(h: &Harness, id: &str) -> bool {
    lock_unpoisoned(&h.service.inner.state)
        .sessions
        .contains_key(id)
}

/// Blocks until the host publishes a matching event.
fn wait_for(h: &Harness, matches: impl Fn(&Value) -> bool) {
    loop {
        let message =
            h.rx.recv_timeout(std::time::Duration::from_secs(10))
                .expect("event");
        if let BusMessage::Shared(_, event) | BusMessage::Desktop(_, event) = message
            && matches(&event)
        {
            return;
        }
    }
}

#[test]
fn an_unconfirmed_stop_closes_the_session() {
    let h = harness();
    let handle = chat(&h, "t");
    set_deadline(&h, std::time::Duration::ZERO);
    h.drain_events();
    interrupt(&h, "t");
    wait_for(&h, |event| {
        event["type"] == "thread-state" && event["status"] == "inactive"
    });
    assert!(!live(&h, "t"));
    let until = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !closed(&handle) {
        assert!(std::time::Instant::now() < until, "not closed");
        std::thread::yield_now();
    }
}

#[test]
fn a_message_waiting_on_an_unconfirmed_stop_is_queued() {
    let h = harness();
    let handle = chat(&h, "t");
    set_deadline(&h, std::time::Duration::from_secs(3600));
    interrupt(&h, "t");
    send(&h, "sendThreadInput", "t", "next");
    set_deadline(&h, std::time::Duration::ZERO);
    h.drain_events();
    h.service.inner.watch_interrupt("t");
    wait_for(&h, |event| event["type"] == "thread-follow-up-queue");

    assert!(!live(&h, "t"));
    assert_eq!(queued_prompts(&h, "t"), ["next"]);
    assert_eq!(queue(&h, "t")["paused"], true);
    assert_eq!(started(&handle), ["first"]);
}

#[test]
fn a_steer_waits_for_an_unconfirmed_stop() {
    let h = harness();
    let handle = chat(&h, "t");
    set_deadline(&h, std::time::Duration::from_secs(3600));
    interrupt(&h, "t");
    send(&h, "setPendingSteer", "t", "next");
    assert_eq!(started(&handle), ["first"]);

    handle
        .sink
        .on_runtime_event(json!({"type":"turn.completed", "state":"cancelled"}));
    assert_eq!(started(&handle), ["first", "next"]);
}

#[test]
fn a_confirmed_stop_keeps_the_session() {
    let h = harness();
    let handle = chat(&h, "t");
    set_deadline(&h, std::time::Duration::from_secs(3600));
    interrupt(&h, "t");
    send(&h, "sendThreadInput", "t", "next");
    assert_eq!(started(&handle), ["first"], "held until the stop lands");

    handle
        .sink
        .on_runtime_event(json!({"type":"turn.completed", "state":"cancelled"}));
    assert_eq!(started(&handle), ["first", "next"]);
    assert!(
        lock_unpoisoned(&h.service.inner.state).sessions["t"]
            .interrupting
            .is_none()
    );
    assert!(!closed(&handle));
}

#[test]
fn a_stopped_turn_still_reports_its_end() {
    let h = harness();
    let handle = chat(&h, "t");
    set_deadline(&h, std::time::Duration::from_secs(3600));
    let turn = lock_unpoisoned(&h.service.inner.state).sessions["t"]
        .active_turn_id
        .clone()
        .expect("running turn");
    interrupt(&h, "t");
    h.service.flush_runtime_events("t");
    h.drain_events();

    let ended =
        json!({"type":"turn.completed", "threadId":"t", "turnId":turn, "state":"cancelled"});
    handle.sink.on_runtime_event(ended.clone());
    handle.sink.on_turn_completed(&turn, Some("cancelled"));
    h.service.flush_runtime_events("t");
    let events = h.drain_events();
    let end = events
        .iter()
        .position(|event| event.to_string().contains("turn.completed"))
        .expect("clients see the end of the stopped turn");
    assert!(
        events[end..]
            .iter()
            .any(|event| event["type"] == "thread-state" && event["status"] == "idle"),
        "the thread settles after the turn ends: {events:?}"
    );

    // A repeat must not end the turn that follows.
    send(&h, "sendThreadInput", "t", "next");
    assert_eq!(started(&handle), ["first", "next"]);
    h.service.flush_runtime_events("t");
    h.drain_events();
    handle.sink.on_runtime_event(ended);
    h.service.flush_runtime_events("t");
    assert!(
        !h.drain_events()
            .iter()
            .any(|event| event.to_string().contains("turn.completed"))
    );
    let guard = lock_unpoisoned(&h.service.inner.state);
    assert!(guard.sessions["t"].active_turn_id.is_some());
    assert_eq!(guard.sessions["t"].status, ThreadStatus::Working);
}

#[test]
fn an_agent_finishes_its_open_rows_however_the_session_ends() {
    type End = fn(&Harness);
    let ends: [(&str, End); 4] = [
        ("close", |h| {
            h.service
                .dispatch("closeThread", &json!({"threadId":"t"}))
                .expect("close");
        }),
        ("stop", |h| interrupt(h, "t")),
        ("reset", |h| h.service.reset_sessions()),
        ("shutdown", |h| h.service.clean_shutdown()),
    ];
    for (name, end) in ends {
        let h = harness();
        {
            let mut state = lock_unpoisoned(&h.backend.next_state);
            state.open_row = true;
            state.stop_retires_session = true;
        }
        chat(&h, "t");
        h.drain_events();
        end(&h);
        assert!(!live(&h, "t"), "{name}");
        let settled = h
            .drain_events()
            .iter()
            .filter(|event| event.to_string().contains("open-row"))
            .count();
        assert_eq!(settled, 1, "{name}");
    }
}

#[test]
fn a_late_stop_leaves_the_replacement_session_alone() {
    let h = harness();
    lock_unpoisoned(&h.backend.next_state).open_row = true;
    chat(&h, "t");
    let stopped = lock_unpoisoned(&h.service.inner.state).sessions["t"].generation;
    h.service
        .dispatch("closeThread", &json!({"threadId":"t"}))
        .expect("close");
    chat(&h, "t");
    h.drain_events();

    h.service.inner.close_stopped_session("t", stopped);
    assert!(live(&h, "t"));
    assert!(
        !h.drain_events()
            .iter()
            .any(|event| event.to_string().contains("open-row"))
    );
}

#[test]
fn a_stop_that_retires_the_provider_keeps_the_queue_usable() {
    let h = harness();
    lock_unpoisoned(&h.backend.next_state).stop_retires_session = true;
    h.db.upsert_project(
        &json!({"id":"p", "name":"P", "location":{"kind":"posix", "path":"/tmp/p"},
            "createdAt":"2026-01-01T00:00:00.000Z"}),
        0,
        &h.events,
    )
    .expect("project");
    let handle = chat(&h, "t");
    h.db.upsert_thread(
        &json!({"id":"t", "projectId":"p", "title":"T", "agentKind":"mock-acp",
            "config":{}, "status":"idle", "attention":"none", "canResumeWithConfig":true,
            "archived":false, "done":false, "starred":false, "presentationMode":"gui",
            "createdAt":"2026-01-01T00:00:00.000Z", "updatedAt":"2026-01-01T00:00:00.000Z"}),
        0,
        &h.events,
    )
    .expect("thread");
    send(&h, "queueThreadFollowUp", "t", "later");

    interrupt(&h, "t");
    assert!(closed(&handle));
    assert!(!live(&h, "t"));
    assert_eq!(queued_prompts(&h, "t"), ["later"]);

    h.service
        .dispatch("resumeThreadFollowUps", &json!({"threadId":"t"}))
        .expect("resume");
    assert_eq!(started(&h.backend.latest_handle()), ["later"]);
}

#[test]
fn a_retiring_stop_tells_the_thread_what_it_could_not_confirm() {
    let h = harness();
    {
        let mut state = lock_unpoisoned(&h.backend.next_state);
        state.stop_retires_session = true;
        state.stop_warning = Some("may still be running".to_owned());
    }
    chat(&h, "t");
    h.drain_events();
    interrupt(&h, "t");
    let warned = h
        .drain_events()
        .iter()
        .filter_map(|batch| batch["events"].as_array())
        .flatten()
        .any(|event| event["type"] == "error" && event["message"] == "may still be running");
    assert!(warned);
}

#[test]
fn stop_while_the_session_opens_withholds_the_first_prompt() {
    let h = harness();
    let service = ThreadSessionService {
        inner: Arc::clone(&h.service.inner),
        owns_sessions: false,
    };
    *lock_unpoisoned(&h.backend.on_open) = Some(Box::new(move || {
        service
            .dispatch("interruptThread", &json!({"threadId":"t"}))
            .expect("interrupt");
    }));
    let error = h
        .service
        .dispatch("startThread", &gui_start_payload("t", "mock-acp", "first"))
        .expect_err("stopped");
    assert!(error.contains("stopped before the prompt"), "{error}");
    assert!(started(&h.backend.latest_handle()).is_empty());
}

fn prompts(handle: &MockProviderHandle) -> Vec<String> {
    handle
        .calls()
        .into_iter()
        .filter_map(|call| match call {
            RecordedCall::StartTurn { prompt, .. } => Some(prompt),
            _ => None,
        })
        .collect()
}

/// Gives sessions started afterwards the `read_thread` tool.
pub(super) fn offer_read_thread(h: &Harness) -> Arc<AppControlsMcpServer> {
    let server = Arc::new(AppControlsMcpServer::new(
        "fixture".into(),
        "test".into(),
        Arc::clone(&h.db),
        Arc::clone(&h.events),
        Arc::new(
            crate::settings_authority::SettingsAuthority::open(h._dir.path()).expect("settings"),
        ),
        None,
    ));
    h.service.set_app_controls(Arc::clone(&server));
    server
}

#[test]
fn a_thread_mention_tells_the_agent_how_to_read_it() {
    let h = harness();
    let server = offer_read_thread(&h);
    let handle = chat(&h, "t");
    handle
        .sink
        .on_runtime_event(json!({"type":"turn.completed", "state":"completed"}));
    h.service
        .dispatch(
            "sendThreadInput",
            &json!({"threadId":"t", "prompt":"see @thread:other", "config":{}, "segments":[
                {"kind":"text", "content":"see "},
                {"kind":"thread", "threadId":"other"}
            ]}),
        )
        .expect("send");
    let sent = prompts(&handle).pop().expect("turn");
    assert!(sent.starts_with("see [thread mention]"), "{sent}");
    assert!(sent.contains("read_thread using this thread_id"), "{sent}");
    assert!(sent.contains("\"other\""), "{sent}");
    assert!(!sent.contains("@thread:"), "{sent}");
    server.stop();
}

fn switch_payload(id: &str) -> Value {
    let mut payload = gui_start_payload(id, "mock-acp", "carry on");
    payload["providerSwitch"] =
        json!({"fromAgentKind":"other-agent", "contextStrategy":"thread-transcript"});
    payload
}

/// The transcript without message texts: dividers keep their item id.
fn rows(h: &Harness, id: &str) -> Vec<String> {
    transcript(h, id)
        .into_iter()
        .map(|(kind, text)| format!("{kind}:{text}"))
        .collect()
}

#[test]
fn a_changed_model_is_recorded_above_the_prompt_it_answers() {
    let h = harness();
    stored_thread(&h, "t");
    let send = |prompt: &str, model: &str, item: Option<&str>| {
        let mut payload = json!({"threadId":"t", "prompt":prompt, "config":{"model":model}});
        if let Some(item) = item {
            payload["modelSwitchItemId"] = json!(item);
        }
        h.service
            .dispatch("sendThreadInput", &payload)
            .expect("send");
        let handle = h.backend.latest_handle();
        let turn = lock_unpoisoned(&h.service.inner.state).sessions["t"]
            .active_turn_id
            .clone()
            .expect("turn");
        handle.sink.on_turn_completed(&turn, None);
    };
    // The host has not run this thread since it started; the client has.
    let mut start = gui_start_payload("t", "mock-acp", "one");
    start["config"]["model"] = json!("b");
    start["previousTurnModel"] = json!("a");
    start["modelSwitchItemId"] = json!("painted-1");
    h.service.dispatch("startThread", &start).expect("start");
    let turn = lock_unpoisoned(&h.service.inner.state).sessions["t"]
        .active_turn_id
        .clone()
        .expect("turn");
    h.backend
        .latest_handle()
        .sink
        .on_turn_completed(&turn, None);
    send("two", "b", None);
    send("three", "c", Some("painted-2"));
    assert_eq!(
        rows(&h, "t"),
        [
            "model_switch:painted-1",
            "user_message:one",
            "user_message:two",
            "model_switch:painted-2",
            "user_message:three",
        ]
    );
}

#[test]
fn a_provider_switch_is_recorded_instead_of_a_model_switch() {
    let h = harness();
    chat(&h, "t");
    lock_unpoisoned(&h.service.inner.state)
        .last_turn_model
        .insert("t".to_owned(), "old-model".to_owned());
    let mut payload = switch_payload("t");
    payload["providerSwitch"]["handoffItemId"] = json!("painted");
    payload["config"]["model"] = json!("new-model");
    h.service.dispatch("startThread", &payload).expect("switch");
    let after_first: Vec<String> = rows(&h, "t").split_off(1);
    assert_eq!(
        after_first,
        ["provider_handoff:painted", "user_message:carry on"]
    );
}

#[test]
fn a_provider_switch_tells_the_new_agent_to_read_the_transcript() {
    let h = harness();
    let server = Arc::new(AppControlsMcpServer::new(
        "test-token".into(),
        "test".into(),
        Arc::clone(&h.db),
        Arc::clone(&h.events),
        Arc::new(
            crate::settings_authority::SettingsAuthority::open(h._dir.path()).expect("settings"),
        ),
        None,
    ));
    h.service.set_app_controls(Arc::clone(&server));
    h.service
        .dispatch("startThread", &switch_payload("t"))
        .expect("switch");
    let sent = prompts(&h.backend.latest_handle()).pop().expect("turn");
    assert!(sent.starts_with("carry on\n\n[provider handoff]"), "{sent}");
    assert!(sent.contains("other-agent"), "{sent}");
    let state = h
        .service
        .dispatch("getThreadSnapshots", &json!({}))
        .expect("snapshots");
    assert!(
        state
            .to_string()
            .contains("\"threadMentionToolsAvailable\":true"),
        "{state}"
    );
    server.stop();
}

#[test]
fn a_provider_switch_note_survives_a_first_message_with_a_slash() {
    let switch = |first: &str| {
        let h = harness();
        let server = offer_read_thread(&h);
        let mut payload = switch_payload("t");
        payload["prompt"] = json!(first);
        h.service.dispatch("startThread", &payload).expect("switch");
        (h, server)
    };
    for first in ["/review this", "/unlisted now"] {
        let (h, server) = switch(first);
        let sent = prompts(&h.backend.latest_handle()).pop().expect("turn");
        assert!(
            sent.starts_with(&format!("{first}\n\n[provider handoff]")),
            "{sent}"
        );
        server.stop();
    }
    // A command the session answers itself takes no text: the note waits.
    let (h, server) = switch("/own-command");
    let handle = h.backend.latest_handle();
    assert_eq!(prompts(&handle), ["/own-command"]);
    finish_turn(&h, "t", &handle, "completed");
    send(&h, "sendThreadInput", "t", "next");
    let sent = prompts(&handle).pop().expect("turn");
    assert!(sent.starts_with("next\n\n[provider handoff]"), "{sent}");
    server.stop();
}

#[test]
fn a_provider_switch_without_read_thread_says_the_context_is_lost() {
    let h = harness();
    h.drain_events();
    h.service
        .dispatch("startThread", &switch_payload("t"))
        .expect("switch");
    assert_eq!(prompts(&h.backend.latest_handle()), ["carry on"]);
    h.service.flush_runtime_events("t");
    let warned = h
        .drain_events()
        .iter()
        .any(|event| event.to_string().contains("without transferring context"));
    assert!(warned);
}

#[test]
fn text_after_an_attachment_is_not_part_of_its_path() {
    let segments = json!([
        { "kind": "attachment", "path": "/tmp/a.png" },
        { "kind": "attachment", "path": "/tmp/b.png" },
        { "kind": "text", "content": "compare these" },
    ]);
    assert_eq!(
        super::super::input::format_prompt_from_segments(Some(&segments), "compare these"),
        "@/tmp/a.png @/tmp/b.png compare these"
    );
}

#[test]
fn ending_a_session_finishes_the_rows_it_left_open() {
    type End = fn(&Harness);
    let ends: [(&str, End); 2] = [
        ("stop", |h| interrupt(h, "t")),
        ("close", |h| {
            h.service
                .dispatch("closeThread", &json!({"threadId":"t"}))
                .expect("close");
        }),
    ];
    for (name, end) in ends {
        let h = harness();
        lock_unpoisoned(&h.backend.next_state).stop_retires_session = true;
        let handle = chat(&h, "t");
        for (id, kind) in [("reply", "assistant_message"), ("tool", "tool_call")] {
            handle.sink.on_runtime_event(
                json!({"type":"item.started", "itemId":id, "itemType":kind, "payload":{}}),
            );
        }
        end(&h);
        assert!(!live(&h, "t"), "{name}");
        h.service.flush_runtime_events("t");
        let history = h.db.thread_history("t").expect("history").expect("thread");
        for (id, status) in [("reply", Value::Null), ("tool", json!("error"))] {
            let item = history["items"]
                .as_array()
                .expect("items")
                .iter()
                .find(|item| item["item_id"] == id)
                .unwrap_or_else(|| panic!("{name} {id}"));
            assert_eq!(item["state"], "completed", "{name} {id}");
            let payload: Value =
                serde_json::from_str(item["payload"].as_str().unwrap_or("null")).expect("payload");
            assert_eq!(payload["status"], status, "{name} {id}");
        }
    }
}

#[test]
fn a_turn_cut_off_by_the_provider_is_marked_interrupted() {
    type End = fn(&MockProviderHandle, &str);
    let ends: [(&str, End); 3] = [
        ("failed turn", |handle, turn| {
            handle.sink.on_runtime_event(
                json!({"type":"turn.completed", "turnId":turn, "state":"failed"}),
            );
        }),
        ("error status", |handle, _| {
            handle
                .sink
                .on_status_change(ThreadStatus::Error, ThreadAttention::Error);
        }),
        ("lost transport", |handle, _| {
            handle.sink.on_exit(None, None)
        }),
    ];
    for (name, end) in ends {
        let h = harness();
        let handle = chat(&h, "t");
        let turn = lock_unpoisoned(&h.service.inner.state).sessions["t"]
            .active_turn_id
            .clone()
            .expect("running turn");
        end(&handle, &turn);
        let thread =
            h.db.execute_op("read_thread", &json!({"id":"t"}))
                .expect("thread row");
        assert_eq!(thread["interruptedTurn"], "error", "{name}");
    }
}

#[test]
fn the_next_turn_retires_the_interrupted_marker() {
    let h = harness();
    let handle = chat(&h, "t");
    let turn = lock_unpoisoned(&h.service.inner.state).sessions["t"]
        .active_turn_id
        .clone()
        .expect("running turn");
    handle
        .sink
        .on_runtime_event(json!({"type":"turn.completed", "turnId":turn, "state":"failed"}));
    send(&h, "sendThreadInput", "t", "again");
    handle
        .sink
        .on_runtime_event(json!({"type":"turn.started", "turnId":"second"}));
    let thread =
        h.db.execute_op("read_thread", &json!({"id":"t"}))
            .expect("thread row");
    assert_eq!(thread["interruptedTurn"], Value::Null);
}

#[test]
fn a_turn_the_user_stopped_is_not_marked_interrupted() {
    let h = harness();
    let handle = chat(&h, "t");
    let turn = lock_unpoisoned(&h.service.inner.state).sessions["t"]
        .active_turn_id
        .clone()
        .expect("running turn");
    interrupt(&h, "t");
    handle
        .sink
        .on_runtime_event(json!({"type":"turn.completed", "turnId":turn, "state":"failed"}));
    handle.sink.on_exit(Some(1), None);
    let thread =
        h.db.execute_op("read_thread", &json!({"id":"t"}))
            .expect("thread row");
    assert_ne!(thread["interruptedTurn"], "error");
}

#[test]
fn a_mention_the_agent_cannot_read_is_refused_before_the_turn() {
    let h = harness();
    let handle = chat(&h, "t");
    let sent = prompts(&handle);
    let segments = json!([{"kind":"thread", "threadId":"other"}]);
    for method in ["sendThreadInput", "queueThreadFollowUp", "setPendingSteer"] {
        let error = h
            .service
            .dispatch(
                method,
                &json!({"threadId":"t", "prompt":"see", "segments":segments, "config":{}}),
            )
            .expect_err(method);
        assert!(error.contains("read_thread"), "{method}: {error}");
    }
    assert_eq!(prompts(&handle), sent);
}

#[test]
fn a_launch_mentioning_an_unreadable_thread_is_refused_before_it_runs() {
    let h = harness();
    stored_thread(&h, "t");
    let mut payload = gui_start_payload("t", "mock-acp", "see");
    payload["segments"] = json!([{"kind":"thread", "threadId":"other"}]);
    let refused = h
        .service
        .dispatch_thread_command("startThread", &payload)
        .expect_err("refused");
    assert!(matches!(refused, ThreadCommandError::ReadUnavailable));
    assert!(h.backend.opened_configs().is_empty());
}

#[test]
fn a_mention_queued_or_steered_during_a_turn_grants_the_cross_host_read() {
    for method in ["queueThreadFollowUp", "setPendingSteer"] {
        let h = harness();
        let server = offer_read_thread(&h);
        chat(&h, "t");
        let nonce = Uuid::new_v4().to_string();
        assert!(
            h.events
                .relay
                .connect("socket", "paired", &nonce, Arc::new(|_| true))
        );
        let reference = h
            .events
            .relay
            .register(
                "paired",
                json!({"targetThreadId":"t", "sourceHostId":"elsewhere", "sourceThreadId":"s",
                    "grantId":Uuid::new_v4().to_string(), "socketNonce":nonce,
                    "responder":"relay", "ttlMs":10000}),
            )
            .expect("registered reference");
        h.service
            .dispatch(
                method,
                &json!({"threadId":"t", "prompt":"see", "config":{},
                    "segments":[{"kind":"thread", "threadId":reference}]}),
            )
            .expect(method);
        let grant =
            h.db.execute_op(
                "cross_host_grants",
                &json!({"action":"read", "receivingThreadId":"t", "reference":reference}),
            )
            .expect("grant");
        assert_eq!(grant, "active", "{method}");
        server.stop();
    }
}

#[test]
fn an_answer_to_a_question_form_names_the_form() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch("startThread", &gui_start_payload("t", "mock-acp", ""))
        .expect("start");
    h.drain_events();
    let answer = json!({"sourceItemId":"form-2", "questions":[
        {"question":"Which colour?", "selected":[{"label":"Blue"}]}]});
    h.service
        .dispatch(
            "sendThreadInput",
            &json!({"threadId":"t", "prompt":"Which colour?\nBlue",
                "config":{"model":"test-model"}, "questionAnswer":answer}),
        )
        .expect("send");
    let events = h.drain_events();
    let message = events
        .iter()
        .filter_map(|event| event["events"].as_array())
        .flatten()
        .find(|event| event["itemType"] == "user_message")
        .expect("user message");
    assert_eq!(message["payload"]["questionAnswer"], answer);
}

/// Opening a thread and closing the host are not activity in it.
#[test]
fn opening_an_idle_thread_leaves_it_in_place() {
    let h = harness();
    stored_thread(&h, "t");
    let stored = || {
        h.db.execute_op("read_thread", &json!({"id":"t"}))
            .expect("read")
    };
    h.service
        .dispatch(
            "ensureThreadRunning",
            &gui_start_payload("t", "mock-acp", ""),
        )
        .expect("open");
    assert_eq!(h.backend.opened_configs().len(), 1);
    assert_eq!(stored()["updatedAt"], "2026-01-01T00:00:00.000Z");
    h.service.clean_shutdown();
    assert_eq!(stored()["status"], "inactive");
    assert_eq!(stored()["updatedAt"], "2026-01-01T00:00:00.000Z");
}
