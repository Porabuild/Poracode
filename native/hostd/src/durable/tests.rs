#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;
use crate::ownership::OwnerLease;

pub(crate) fn test_services(dir: &Path) -> (Arc<DurableServices>, OwnerLease) {
    test_services_with_options(dir, false)
}

/// The services' database and bus, for tests of the surfaces that command them.
pub(crate) fn shared_state(svc: &DurableServices) -> (Arc<EmbeddedDb>, Arc<EventBus>) {
    (Arc::clone(&svc.db), Arc::clone(&svc.events))
}

pub(crate) fn bridge_of(svc: &DurableServices) -> Option<Arc<SupervisorBridgeClient>> {
    svc.supervisor_bridge.clone()
}

#[test]
fn idle_pr_watch_loop_wakes_for_shutdown() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let worker = spawn_pr_watch_loop(Arc::clone(&svc)).expect("watch worker");
    svc.shutdown();
    worker.join().expect("watch worker shutdown");
}

#[test]
fn memory_capture_wakes_on_settings_commit_and_shutdown() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let worker = spawn_memory_capture_loop(Arc::clone(&svc)).expect("memory worker");
    let revision = *lock_unpoisoned(&svc.memory_wakeup.0);
    crate::settings_authority::write_compat_settings_patch(
        svc.settings.as_deref(),
        Some(&svc.db),
        &svc.events,
        &json!({"memory": {"enabled": false, "learning": true}}),
        None,
        true,
        true,
    )
    .expect("commit memory settings");
    assert_ne!(*lock_unpoisoned(&svc.memory_wakeup.0), revision);
    svc.shutdown();
    worker.join().expect("memory worker shutdown");
}

#[test]
fn schedule_timer_wakes_for_committed_due_task_and_shutdown() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let (subscription, events) = svc.events.subscribe();
    let worker = spawn_schedule_timer(Arc::clone(&svc)).expect("start schedule timer");
    let revision = svc.db.schedule_revision();
    svc.db
        .upsert_schedule(
            &json!({
                "id": "wake-test", "name": "Wake test", "enabled": true,
                "prompt": "Check status", "agentKind": "codex", "config": {},
                "recurrence": { "kind": "interval", "every": 60, "unit": "minutes" },
                "nextRunAt": "2020-01-01T00:00:00.000Z",
                "createdAt": "2020-01-01T00:00:00.000Z", "updatedAt": "2020-01-01T00:00:00.000Z"
            }),
            &svc.events,
        )
        .expect("upsert schedule");
    assert_ne!(svc.db.schedule_revision(), revision);
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut ran = false;
    while let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) {
        let Ok((_, raw)) = events.recv_timeout(remaining) else {
            break;
        };
        if serde_json::from_str::<Value>(&raw).is_ok_and(|frame| {
            frame["event"]["type"] == "schedule-run-updated"
                && frame["event"]["scheduleId"] == "wake-test"
        }) {
            ran = true;
            break;
        }
    }
    svc.shutdown.trigger();
    svc.db.wake_schedules();
    worker.join().expect("schedule timer shutdown");
    svc.events.unsubscribe(&subscription);
    assert!(ran, "committed due schedule must wake the timer");
}

#[test]
fn schedule_deadline_projection_omits_disabled_tasks_and_payloads() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let due = "2020-01-01T00:00:00.000Z";
    for (id, enabled) in [("enabled", true), ("disabled", false)] {
        svc.db
            .upsert_schedule(
                &json!({
                    "id": id, "name": id, "enabled": enabled, "prompt": "large prompt",
                    "agentKind": "codex", "config": {"model": "test"},
                    "recurrence": {"kind": "interval", "every": 60, "unit": "minutes"},
                    "nextRunAt": due, "createdAt": due, "updatedAt": due
                }),
                &svc.events,
            )
            .expect("save schedule");
    }
    let deadlines = svc.db.schedule_deadlines().expect("read deadlines");
    assert_eq!(deadlines, vec![json!({"enabled": 1, "nextRunAt": due})]);
    assert_eq!(next_schedule_deadline(&deadlines, None), parse_iso_ms(due));
}

#[test]
fn schedule_deadline_ignores_disabled_and_invalid_entries() {
    assert_eq!(next_schedule_deadline(&[], None), None);
    assert_eq!(
        next_schedule_deadline(
            &[
                json!({"enabled": false, "nextRunAt": "2020-01-01T00:00:00.000Z"}),
                json!({"enabled": true, "nextRunAt": "invalid"}),
                json!({"task": {"enabled": true, "nextRunAt": "2020-01-02T00:00:00.000Z"}}),
                json!({"enabled": true, "nextRunAt": "2020-01-01T00:00:00.000Z"}),
            ],
            None
        ),
        parse_iso_ms("2020-01-01T00:00:00.000Z")
    );
}

#[test]
fn schedule_retry_does_not_delay_other_deadlines() {
    let now = parse_iso_ms("2020-01-01T00:00:00.000Z").expect("valid date");
    let entries = [
        json!({"task": {"enabled": true, "nextRunAt": "2019-12-31T23:59:00.000Z"}}),
        json!({"task": {"enabled": true, "nextRunAt": "2020-01-01T00:00:02.000Z"}}),
    ];
    assert_eq!(
        next_schedule_deadline(&entries, Some((now, now + SCHEDULE_RETRY_MS))),
        Some(now + 2_000)
    );
    assert_eq!(
        next_schedule_deadline(&entries[..1], Some((now, now + SCHEDULE_RETRY_MS))),
        Some(now + SCHEDULE_RETRY_MS)
    );
    assert_eq!(
        next_schedule_deadline(&entries, Some((now, now + 30_000))),
        Some(now + 2_000)
    );
}

#[test]
fn stale_schedule_completion_does_not_finish_reused_thread() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    lock_unpoisoned(&svc.schedule_state).in_flight.insert(
        "schedule".to_owned(),
        ActiveScheduleRun {
            run_id: "new-run".to_owned(),
            thread_id: "reused-thread".to_owned(),
            ..ActiveScheduleRun::default()
        },
    );
    // The completion of a turn this run never saw start.
    svc.handle_schedule_bus_event(&json!({
        "type": "thread-runtime-events", "threadId": "reused-thread",
        "events": [{"type": "turn.completed", "turnId": "older", "state": "completed"}]
    }));
    assert_eq!(
        lock_unpoisoned(&svc.schedule_state).in_flight["schedule"].run_id,
        "new-run"
    );
}

#[test]
fn schedule_observer_survives_unrelated_bus_overflow() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let worker = spawn_schedule_observer(Arc::clone(&svc)).expect("start observer");
    for _ in 0..=crate::events::SUBSCRIBER_CHANNEL_CAPACITY {
        svc.events.publish(json!({"type":"unrelated"}));
    }
    assert_eq!(svc.events.subscriber_count(), 1);
    lock_unpoisoned(&svc.schedule_state).in_flight.insert(
        "schedule".to_owned(),
        ActiveScheduleRun {
            run_id: "run".to_owned(),
            thread_id: "thread".to_owned(),
            ..ActiveScheduleRun::default()
        },
    );
    svc.events
        .publish(json!({"type":"thread-state", "threadId":"thread", "status":"working"}));
    svc.events
        .publish(json!({"type":"thread-state", "threadId":"thread", "status":"idle"}));
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while !lock_unpoisoned(&svc.schedule_state).in_flight.is_empty()
        && std::time::Instant::now() < deadline
    {
        thread::yield_now();
    }
    assert!(lock_unpoisoned(&svc.schedule_state).in_flight.is_empty());
    svc.shutdown();
    worker.join().expect("stop observer");
    assert_eq!(svc.events.subscriber_count(), 0);
}

#[test]
fn schedule_observer_wakes_when_shutdown_unsubscribes() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let worker = spawn_schedule_observer(Arc::clone(&svc)).expect("start observer");
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while svc.events.subscriber_count() == 0 && std::time::Instant::now() < deadline {
        thread::yield_now();
    }
    assert_eq!(svc.events.subscriber_count(), 1);
    svc.shutdown();
    worker.join().expect("stop observer");
    assert_eq!(svc.events.subscriber_count(), 0);
}
#[test]
fn schedule_wait_observes_shutdown_even_after_revision_was_read() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    svc.shutdown.trigger();
    svc.db.wake_schedules();
    let revision = svc.db.schedule_revision();
    let (done, rx) = std::sync::mpsc::channel();
    let worker_svc = Arc::clone(&svc);
    let worker = thread::spawn(move || {
        worker_svc
            .db
            .wait_for_schedules(revision, None, worker_svc.shutdown.flag());
        let _ = done.send(());
    });
    let stopped = rx.recv_timeout(Duration::from_secs(2)).is_ok();
    svc.db.wake_schedules();
    worker.join().expect("schedule waiter");
    assert!(stopped, "shutdown must prevent an indefinite wait");
}

fn test_services_with_options(dir: &Path, staging: bool) -> (Arc<DurableServices>, OwnerLease) {
    let lease = OwnerLease::acquire(dir).expect("acquire lease");
    let custody = lease.custody();
    let db_path = dir.join("state.sqlite");
    let db = Arc::new(EmbeddedDb::open(&db_path).expect("open db"));
    let settings = Arc::new(SettingsAuthority::open(dir).expect("open settings"));
    let auth = Arc::new(AuthStore::open(&dir.join("remote-access-auth.json")));
    let events = Arc::new(EventBus::new());
    let svc = Arc::new(
        DurableServices::new(
            DurableConfig {
                base_dir: dir.to_path_buf(),
                database_path: db_path,
                host_id: "host-1".to_owned(),
                owner_generation: lease.generation().to_owned(),
                profile_namespace: "test".to_owned(),
                mode: "headless".to_owned(),
                app_version: "1.0.0".to_owned(),
                http_base_url: Some("http://127.0.0.1:8080".to_owned()),
                ws_base_url: Some("ws://127.0.0.1:8080/ws".to_owned()),
                build: HostBuildIdentity {
                    version: "1.0.0".to_owned(),
                    source_revision: Some("deadbeef".to_owned()),
                    entrypoint_sha256: Some("a".repeat(64)),
                    root: dir.to_string_lossy().into_owned(),
                    layout_kind: "prefix".to_owned(),
                },
                staging,
            },
            custody,
            db,
            events,
        )
        .with_settings(settings)
        .with_auth(auth),
    );
    (svc, lease)
}

#[test]
fn memory_capture_enforces_500_row_and_2mib_bounds_and_skips_pre_opt_in() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, mut lease) = test_services(tmp.path());
    // Enable memory learning.
    svc.db
        .update_shared_settings(
            &json!({ "memory": { "enabled": true, "learning": true, "settleSeconds": 0 } }),
            None,
            &svc.events,
        )
        .expect("enable memory");

    let now = 2_000_000_000_000u64;
    // Project + thread created BEFORE opt-in (should be marked historical and skipped).
    svc.db
        .upsert_project(
            &json!({"id":"proj-1","name":"P","location":{"kind":"local","path":tmp.path().to_string_lossy()}}),
            0,
            &svc.events,
        )
        .expect("upsert project");
    svc.db
        .upsert_thread(
            &json!({
                "id": "th-old",
                "projectId": "proj-1",
                "title": "Old",
                "agentKind": "codex",
                "config": {},
                "status": "idle",
                "attention": "none",
                "createdAt": "2020-01-01T00:00:00.000Z",
                "updatedAt": "2020-01-01T00:00:00.000Z",
                "lastTurnEndedAt": "2020-01-01T00:00:00.000Z"
            }),
            0,
            &svc.events,
        )
        .expect("upsert old thread");
    svc.db
        .execute_op(
            "replace_thread_runtime_items",
            &json!({
                "threadId": "th-old",
                "items": [{
                    "id": "u1",
                    "position": 1,
                    "type": "user_message",
                    "state": "completed",
                    "payload": { "text": "Always use spaces instead of tabs in this project" }
                }]
            }),
        )
        .expect("insert old item");

    // Run first pass: admits capture cutoff at `now` (`op_start_capture` fast-forwards
    // pre-opt-in thread cursors so nothing from `th-old` is captured).
    let stats1 = svc.run_memory_capture_pass(now).expect("pass 1");
    assert_eq!(stats1.captured, 0);
    // Any historical row inserted under an older `lastTurnEndedAt` is also skipped.
    svc.db
        .execute_op(
            "replace_thread_runtime_items",
            &json!({
                "threadId": "th-old",
                "items": [
                    {
                        "id": "u1",
                        "position": 1,
                        "type": "user_message",
                        "state": "completed",
                        "payload": { "text": "Always use spaces instead of tabs in this project" }
                    },
                    {
                        "id": "u2",
                        "position": 2,
                        "type": "user_message",
                        "state": "completed",
                        "payload": { "text": "Pre-opt-in follow-up note" }
                    }
                ]
            }),
        )
        .expect("insert second old item");
    let stats_hist = svc.run_memory_capture_pass(now + 1_000).expect("pass hist");
    assert_eq!(stats_hist.captured, 0);
    assert_eq!(stats_hist.skipped_historical, 1);

    // Now add a post-opt-in thread with 550 rows (> 500 cap).
    let after_iso = format_iso_ms(now + 120_000);
    svc.db
        .upsert_thread(
            &json!({
                "id": "th-new",
                "projectId": "proj-1",
                "title": "New",
                "agentKind": "codex",
                "config": {},
                "status": "idle",
                "attention": "none",
                "createdAt": after_iso,
                "updatedAt": after_iso,
                "lastTurnEndedAt": after_iso
            }),
            1,
            &svc.events,
        )
        .expect("upsert new thread");
    let items: Vec<Value> = (1..=550)
        .map(|i| {
            json!({
                "id": format!("m-{i}"),
                "position": i,
                "type": "user_message",
                "state": "completed",
                "payload": { "text": format!("Always prefer concise output #{i}") }
            })
        })
        .collect();
    svc.db
        .execute_op(
            "replace_thread_runtime_items",
            &json!({ "threadId": "th-new", "items": items }),
        )
        .expect("insert 550 items");

    let stats2 = svc.run_memory_capture_pass(now + 300_000).expect("pass 2");
    assert!(
        stats2.rows_inspected <= MEMORY_CAPTURE_MAX_ROWS_PER_PASS,
        "rows_inspected={} exceeded 500",
        stats2.rows_inspected
    );
    assert!(stats2.bytes_inspected <= MEMORY_CAPTURE_MAX_BYTES_PER_PASS);

    lease.release();
}

#[test]
fn schedule_advances_before_fast_completion() {
    use crate::supervisor_bridge::SupervisorBridgeAddress;
    use poracode_framing::{FrameLimit, encode_json_frame};
    use std::io::{Read, Write};

    fn read_frame(stream: &mut TcpStream) -> Value {
        let mut size = [0; 4];
        stream.read_exact(&mut size).expect("frame size");
        let mut kind = [0];
        stream.read_exact(&mut kind).expect("frame kind");
        assert_eq!(kind[0], 1);
        let mut payload = vec![0; u32::from_be_bytes(size) as usize];
        stream.read_exact(&mut payload).expect("frame payload");
        serde_json::from_slice(&payload).expect("frame JSON")
    }

    fn write_frame(stream: &mut TcpStream, value: &Value) {
        let frame = encode_json_frame(FrameLimit::new(1_000_000), value.to_string().as_bytes())
            .expect("encode frame");
        stream.write_all(&frame).expect("write frame");
    }

    let tmp = tempfile::tempdir().expect("tempdir");
    let (mut svc, mut lease) = test_services(tmp.path());
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind supervisor");
    let address = listener.local_addr().expect("supervisor address");
    let (send_service, receive_service) = std::sync::mpsc::channel::<Arc<DurableServices>>();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("accept supervisor");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("read timeout");
        let _hello = read_frame(&mut stream);
        write_frame(
            &mut stream,
            &json!({
                "kind": "hello", "protocolVersion": 1, "role": "supervisor"
            }),
        );
        let mut request = read_frame(&mut stream);
        if request["type"] == "getAgentStatuses" {
            write_frame(
                &mut stream,
                &json!({"replyTo": request["id"], "ok": true, "data": {}}),
            );
            request = read_frame(&mut stream);
        }
        assert_eq!(request["type"], "startThread");
        let thread_id = request["payload"]["threadId"].as_str().expect("thread id");
        let service = receive_service.recv().expect("service");
        service.handle_schedule_bus_event(&json!({
            "type": "thread-runtime-events", "threadId": thread_id,
            "events": [
                {"type": "turn.started", "turnId": "a"},
                {"type": "turn.completed", "turnId": "a", "state": "completed"}
            ]
        }));
        write_frame(
            &mut stream,
            &json!({"replyTo": request["id"], "ok": true, "data": {}}),
        );
    });
    let bridge = SupervisorBridgeClient::connect(SupervisorBridgeAddress::Tcp(address), "test")
        .expect("connect supervisor");
    Arc::get_mut(&mut svc)
        .expect("unique service")
        .supervisor_bridge = Some(Arc::new(bridge));
    send_service.send(Arc::clone(&svc)).expect("send service");
    let due = "2020-01-01T00:00:00.000Z";
    svc.db
        .upsert_schedule(
            &json!({
                "id": "fast", "name": "Fast", "prompt": "Run", "agentKind": "codex",
                "config": {}, "recurrence": {"kind": "interval", "every": 60, "unit": "minutes"},
                "enabled": true, "nextRunAt": due, "createdAt": due, "updatedAt": due
            }),
            &svc.events,
        )
        .expect("save schedule");
    let tick = svc.tick_schedules_once(now_ms()).expect("tick");
    assert_eq!(tick.launched, 1);
    server.join().expect("supervisor");
    let schedules = svc.db.schedules().expect("schedules");
    let task = &schedules["schedules"][0];
    assert_eq!(task["lastStatus"], "succeeded");
    assert!(task["nextRunAt"].as_str().is_some_and(|next| next > due));
    assert_eq!(
        svc.tick_schedules_once(now_ms())
            .expect("second tick")
            .launched,
        0
    );
    let runs = svc
        .db
        .execute_op("read_schedule_inbox", &json!({"filter": "all"}))
        .expect("read runs");
    assert_eq!(runs[0]["status"], "succeeded");
    lease.release();
}

#[test]
fn a_refused_schedule_outcome_is_retried_before_it_is_announced() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, mut lease) = test_services(tmp.path());
    let due = "2020-01-01T00:00:00.000Z";
    svc.db
        .upsert_schedule(
            &json!({
                "id": "s", "name": "S", "prompt": "Run", "agentKind": "codex",
                "config": {}, "recurrence": {"kind": "interval", "every": 60, "unit": "minutes"},
                "enabled": true, "nextRunAt": due, "createdAt": due, "updatedAt": due
            }),
            &svc.events,
        )
        .expect("save schedule");
    let sql = |text: &str| {
        let path = tmp.path().join("state.sqlite");
        assert!(path.is_file(), "{}", path.display());
        rusqlite::Connection::open(path)
            .expect("second connection")
            .execute_batch(text)
            .expect("sql");
    };
    let (_, announced) = svc.events.subscribe_v3(true);
    let statuses = || {
        announced
            .try_iter()
            .filter_map(|message| match message {
                crate::events::BusMessage::Shared(_, event)
                | crate::events::BusMessage::Desktop(_, event) => Some(event),
                crate::events::BusMessage::TerminalOutput(_) => None,
            })
            .filter(|event| event["type"] == "schedule-run-updated")
            .map(|event| event["status"].as_str().unwrap_or("").to_owned())
            .collect::<Vec<_>>()
    };
    let stored = || {
        let runs = svc
            .db
            .execute_op("read_schedule_inbox", &json!({"filter": "all"}))
            .expect("runs");
        let schedules = svc.db.schedules().expect("schedules");
        (
            runs[0]["status"].clone(),
            schedules["schedules"][0]["lastStatus"].clone(),
        )
    };

    // No supervisor is attached, so the launch fails after the run is stored.
    sql(
        "CREATE TRIGGER refuse_run BEFORE UPDATE ON scheduled_task_runs \
         BEGIN SELECT RAISE(ABORT, 'disk refused'); END;",
    );
    assert_eq!(svc.tick_schedules_once(now_ms()).expect("tick").failed, 1);
    assert_eq!(statuses(), ["running"]);
    assert_eq!(stored(), (json!("running"), json!("running")));

    svc.retry_unsaved_schedule_runs();
    assert!(svc.has_unsaved_schedule_runs(), "kept while refused");
    assert!(statuses().is_empty());

    sql("DROP TRIGGER refuse_run;");
    svc.retry_unsaved_schedule_runs();
    assert!(!svc.has_unsaved_schedule_runs());
    assert_eq!(statuses(), ["failed"]);
    assert_eq!(stored(), (json!("failed"), json!("failed")));
    lease.release();
}

#[test]
fn schedule_tick_creates_durable_run_before_supervisor_failure() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, mut lease) = test_services(tmp.path());
    svc.db
        .upsert_schedule(
            &json!({
                "id": "sched-1",
                "name": "Nightly",
                "prompt": "Check status",
                "agentKind": "codex",
                "config": {},
                "recurrence": { "kind": "interval", "every": 60, "unit": "minutes" },
                "enabled": true,
                "nextRunAt": "2020-01-01T00:00:00.000Z",
                "createdAt": "2020-01-01T00:00:00.000Z",
                "updatedAt": "2020-01-01T00:00:00.000Z"
            }),
            &svc.events,
        )
        .expect("upsert schedule");
    let tick = svc
        .tick_schedules_once(2_000_000_000_000)
        .expect("tick schedules");
    assert_eq!(tick.evaluated, 1);
    assert_eq!(tick.failed, 1);
    let inbox = svc
        .db
        .execute_op("read_schedule_inbox", &json!({ "filter": "all" }))
        .expect("read inbox");
    let runs = inbox.as_array().expect("runs array");
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0]["status"], "failed");
    lease.release();
}

fn send_control_http(addr: SocketAddr, secret: &[u8], body: &Value) -> (u16, Option<Value>) {
    let encoded = body.to_string();
    let authority = format!("127.0.0.1:{}", addr.port());
    let issued_at = now_ms();
    let nonce_raw = [7u8; 32];
    let nonce = URL_SAFE_NO_PAD.encode(nonce_raw);
    let mac = compute_control_mac(
        secret,
        "request",
        &json!(["POST", "/control", authority, issued_at, nonce]),
        encoded.as_bytes(),
    );
    let mut stream = TcpStream::connect(addr).expect("connect control");
    let req = format!(
        "POST /control HTTP/1.1\r\nHost: {authority}\r\nContent-Type: application/json\r\nAuthorization: Poracode-Control {issued_at}.{nonce}.{mac}\r\nContent-Length: {}\r\n\r\n{encoded}",
        encoded.len()
    );
    stream.write_all(req.as_bytes()).expect("write request");
    let mut resp = String::new();
    stream.read_to_string(&mut resp).expect("read response");
    let (head, raw_body) = resp.split_once("\r\n\r\n").expect("http framing");
    let status_code = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .expect("status code");
    let parsed = if raw_body.trim().is_empty() {
        None
    } else {
        Some(serde_json::from_str::<Value>(raw_body).expect("json reply"))
    };
    (status_code, parsed)
}

#[test]
fn host_control_server_writes_discovery_and_authenticates_hmac() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, mut lease) = test_services(tmp.path());
    let shutdown_flag = Arc::new(AtomicBool::new(false));
    let shutdown_flag_cb = Arc::clone(&shutdown_flag);
    let addr = svc
        .start_host_control(Some(Arc::new(move || {
            shutdown_flag_cb.store(true, Ordering::SeqCst);
        })))
        .expect("start control");
    let discovery_path = tmp.path().join(HOST_CONTROL_DISCOVERY_FILE);
    assert!(discovery_path.is_file());
    let discovery: Value =
        serde_json::from_slice(&std::fs::read(&discovery_path).expect("read discovery"))
            .expect("parse discovery");
    assert_eq!(discovery["formatVersion"], 1);
    assert_eq!(discovery["transport"]["port"], addr.port());
    let token = discovery["token"].as_str().expect("token");
    let secret = URL_SAFE_NO_PAD.decode(token).expect("decode token");

    // 1. describe
    let req_id_1 = Uuid::new_v4().to_string();
    let (code, body) = send_control_http(
        addr,
        &secret,
        &json!({
            "version": 2,
            "requestId": req_id_1,
            "ownerGeneration": lease.generation(),
            "operation": "describe",
            "payload": {}
        }),
    );
    assert_eq!(code, 200);
    let reply = body.expect("reply");
    assert_eq!(reply["ok"], json!(true));
    assert_eq!(
        reply["result"]["operations"],
        json!(["describe", "issue-pairing"])
    );
    assert_eq!(reply["result"]["endpoint"], json!("http://127.0.0.1:8080"));
    assert_eq!(reply["result"]["mode"], json!("headless"));

    // 2. status
    let (code, body) = send_control_http(
        addr,
        &secret,
        &json!({
            "version": 2,
            "requestId": Uuid::new_v4().to_string(),
            "ownerGeneration": lease.generation(),
            "operation": "status",
            "payload": {}
        }),
    );
    assert_eq!(code, 200);
    let status = body.expect("status");
    assert_eq!(status["result"]["admission"], json!("open"));
    assert_eq!(status["result"]["build"]["layoutKind"], json!("prefix"));

    // 3. issue-pairing + receipt deduplication on mutating op
    let pairing_req_id = Uuid::new_v4().to_string();
    let pairing_req = json!({
        "version": 2,
        "requestId": pairing_req_id,
        "ownerGeneration": lease.generation(),
        "operation": "issue-pairing",
        "payload": { "preset": "viewer" }
    });
    let (code, p1) = send_control_http(addr, &secret, &pairing_req);
    assert_eq!(code, 200);
    let p1 = p1.expect("pairing");
    assert!(
        p1["result"]["pairingUrl"]
            .as_str()
            .expect("pairingUrl")
            .starts_with("http://127.0.0.1:8080/#token=")
    );
    // Retry with same requestId returns cached receipt
    let (code, p2) = send_control_http(addr, &secret, &pairing_req);
    assert_eq!(code, 200);
    assert_eq!(p1, p2.expect("cached pairing"));

    // 4. admit when not staging returns "not-staging"
    let (code, admit_err) = send_control_http(
        addr,
        &secret,
        &json!({
            "version": 2,
            "requestId": Uuid::new_v4().to_string(),
            "ownerGeneration": lease.generation(),
            "operation": "admit",
            "payload": {
                "expectedVersion": "1.0.0",
                "expectedEntrypointSha256": "a".repeat(64)
            }
        }),
    );
    assert_eq!(code, 200);
    assert_eq!(
        admit_err.expect("admit")["error"]["code"],
        json!("not-staging")
    );

    // 5. generation-mismatch
    let (code, gen_err) = send_control_http(
        addr,
        &secret,
        &json!({
            "version": 2,
            "requestId": Uuid::new_v4().to_string(),
            "ownerGeneration": Uuid::new_v4().to_string(),
            "operation": "describe",
            "payload": {}
        }),
    );
    assert_eq!(code, 200);
    assert_eq!(
        gen_err.expect("gen")["error"]["code"],
        json!("generation-mismatch")
    );

    // 6. admin dispatch + unsupported version HTTP 400
    let (code, admin_ok) = send_control_http(
        addr,
        &secret,
        &json!({
            "version": 2,
            "requestId": Uuid::new_v4().to_string(),
            "ownerGeneration": lease.generation(),
            "operation": "admin",
            "payload": {
                "adminVersion": 1,
                "command": { "action": "clients-list" }
            }
        }),
    );
    assert_eq!(code, 200);
    assert_eq!(
        admin_ok.expect("admin")["result"]["outcome"]["ok"],
        json!(true)
    );

    let (code, _) = send_control_http(
        addr,
        &secret,
        &json!({
            "version": 2,
            "requestId": Uuid::new_v4().to_string(),
            "ownerGeneration": lease.generation(),
            "operation": "admin",
            "payload": {
                "adminVersion": 99,
                "command": { "action": "clients-list" }
            }
        }),
    );
    assert_eq!(code, 400);

    // 7. shutdown returns { accepted: true } and triggers callback
    let (code, sd) = send_control_http(
        addr,
        &secret,
        &json!({
            "version": 2,
            "requestId": Uuid::new_v4().to_string(),
            "ownerGeneration": lease.generation(),
            "operation": "shutdown",
            "payload": {}
        }),
    );
    assert_eq!(code, 200);
    assert_eq!(sd.expect("shutdown")["result"]["accepted"], json!(true));
    std::thread::sleep(Duration::from_millis(50));
    assert!(shutdown_flag.load(Ordering::SeqCst));

    svc.shutdown();
    assert!(!discovery_path.exists());
    lease.release();
}

#[test]
fn non_staging_upgrade_status_waits_for_listener_ready() {
    use std::sync::mpsc::{self, RecvTimeoutError};

    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, mut lease) = test_services(tmp.path());
    {
        let mut runtime = lock_unpoisoned(&svc.control_runtime);
        runtime.state = "starting".to_owned();
        runtime.endpoint = None;
    }
    let addr = svc.start_host_control(None).expect("start control");
    let discovery: Value = serde_json::from_slice(
        &std::fs::read(tmp.path().join(HOST_CONTROL_DISCOVERY_FILE)).expect("read"),
    )
    .expect("parse");
    let secret = URL_SAFE_NO_PAD
        .decode(discovery["token"].as_str().expect("token"))
        .expect("decode");
    let request = json!({
        "version": 2,
        "requestId": Uuid::new_v4().to_string(),
        "ownerGeneration": lease.generation(),
        "operation": "upgrade-status",
        "payload": {}
    });
    let (started, start_rx) = mpsc::channel();
    let (done, done_rx) = mpsc::channel();
    let worker = thread::spawn(move || {
        started.send(()).expect("started");
        let _ = done.send(send_control_http(addr, &secret, &request));
    });
    start_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("request started");
    let early = done_rx.recv_timeout(Duration::from_millis(250));
    svc.set_control_ready(Some("http://127.0.0.1:9999".to_owned()));
    let waited = matches!(early, Err(RecvTimeoutError::Timeout));
    let reply = match early {
        Ok(reply) => Some(reply),
        Err(_) => done_rx.recv_timeout(Duration::from_secs(3)).ok(),
    };
    svc.shutdown();
    lease.release();
    if reply.is_some() {
        worker.join().expect("control request");
    }
    assert!(waited, "upgrade status must wait for the listener");
    let (code, response) = reply.expect("upgrade status after listener ready");
    assert_eq!(code, 200);
    let response = response.expect("upgrade status");
    assert_eq!(response["result"]["state"], json!("ready"));
    assert_eq!(response["result"]["admission"], json!("open"));
    assert_eq!(
        response["result"]["endpoint"],
        json!("http://127.0.0.1:9999")
    );
}

#[test]
fn host_control_server_staging_admit_lifecycle() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, mut lease) = test_services_with_options(tmp.path(), true);
    let admitted = Arc::new(AtomicBool::new(false));
    let admitted_cb = Arc::clone(&admitted);
    let addr = svc
        .start_host_control_with_admit(
            None,
            Some(Arc::new(move || {
                admitted_cb.store(true, Ordering::SeqCst);
                Ok(())
            })),
        )
        .expect("start control");
    let discovery: Value = serde_json::from_slice(
        &std::fs::read(tmp.path().join(HOST_CONTROL_DISCOVERY_FILE)).expect("read"),
    )
    .expect("parse");
    let secret = URL_SAFE_NO_PAD
        .decode(discovery["token"].as_str().expect("token"))
        .expect("decode");

    // While held & starting, status reports admission="held" and admin returns "not-ready"
    let (_, st) = send_control_http(
        addr,
        &secret,
        &json!({
            "version": 2,
            "requestId": Uuid::new_v4().to_string(),
            "ownerGeneration": lease.generation(),
            "operation": "status",
            "payload": {}
        }),
    );
    let st = st.expect("status");
    assert_eq!(st["result"]["admission"], json!("held"));
    assert_eq!(st["result"]["state"], json!("starting"));

    let (_, not_ready) = send_control_http(
        addr,
        &secret,
        &json!({
            "version": 2,
            "requestId": Uuid::new_v4().to_string(),
            "ownerGeneration": lease.generation(),
            "operation": "admin",
            "payload": { "adminVersion": 1, "command": { "action": "clients-list" } }
        }),
    );
    assert_eq!(
        not_ready.expect("admin")["error"]["code"],
        json!("not-ready")
    );

    // Mismatched sha fails with "identity-mismatch" without triggering callback
    let (_, mismatch) = send_control_http(
        addr,
        &secret,
        &json!({
            "version": 2,
            "requestId": Uuid::new_v4().to_string(),
            "ownerGeneration": lease.generation(),
            "operation": "admit",
            "payload": {
                "expectedVersion": "1.0.0",
                "expectedEntrypointSha256": "b".repeat(64)
            }
        }),
    );
    assert_eq!(
        mismatch.expect("mismatch")["error"]["code"],
        json!("identity-mismatch")
    );
    assert!(!admitted.load(Ordering::SeqCst));

    // Exact match admits held -> open and is idempotent on subsequent admit
    let (_, open1) = send_control_http(
        addr,
        &secret,
        &json!({
            "version": 2,
            "requestId": Uuid::new_v4().to_string(),
            "ownerGeneration": lease.generation(),
            "operation": "admit",
            "payload": {
                "expectedVersion": "1.0.0",
                "expectedEntrypointSha256": "a".repeat(64)
            }
        }),
    );
    assert!(admitted.load(Ordering::SeqCst));
    assert_eq!(open1.expect("open1")["result"]["admission"], json!("open"));

    let (_, open2) = send_control_http(
        addr,
        &secret,
        &json!({
            "version": 2,
            "requestId": Uuid::new_v4().to_string(),
            "ownerGeneration": lease.generation(),
            "operation": "admit",
            "payload": {
                "expectedVersion": "1.0.0",
                "expectedEntrypointSha256": "a".repeat(64)
            }
        }),
    );
    assert_eq!(open2.expect("open2")["result"]["admission"], json!("open"));

    // Marking control ready transitions state="ready" and enables admin
    svc.set_control_ready(Some("http://127.0.0.1:9999".to_owned()));
    let (_, admin_ok) = send_control_http(
        addr,
        &secret,
        &json!({
            "version": 2,
            "requestId": Uuid::new_v4().to_string(),
            "ownerGeneration": lease.generation(),
            "operation": "admin",
            "payload": { "adminVersion": 1, "command": { "action": "clients-list" } }
        }),
    );
    assert_eq!(
        admin_ok.expect("admin")["result"]["outcome"]["ok"],
        json!(true)
    );

    svc.shutdown();
    lease.release();
}

#[test]
fn cancel_schedule_run_and_completion_observer_transition_running_runs() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, mut lease) = test_services(tmp.path());
    svc.db
        .upsert_schedule(
            &json!({
                "id": "sched-obs",
                "name": "Observer test",
                "prompt": "Run task",
                "agentKind": "codex",
                "config": {},
                "recurrence": { "kind": "interval", "every": 60, "unit": "minutes" },
                "enabled": true,
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            &svc.events,
        )
        .expect("upsert schedule");

    // Insert a running attempt tracked in in_flight and verify turn completion observer marks it succeeded.
    svc.db
        .execute_op(
            "insert_schedule_run",
            &json!({
                "run": {
                    "id": "run-1",
                    "scheduleId": "sched-obs",
                    "threadId": "thread-obs-1",
                    "scheduledFor": "2026-01-01T00:00:00.000Z",
                    "trigger": "scheduled",
                    "attempt": 1,
                    "iteration": 1,
                    "startedAt": "2026-01-01T00:00:00.000Z",
                    "status": "running",
                    "result": { "version": 1, "unread": true, "archivedAt": null }
                }
            }),
        )
        .expect("insert run-1");
    let (subscription, rx) = svc.events.subscribe_v3(false);
    svc.db
        .update_schedule_run_state(&json!({"id":"run-1","unread":false}), &svc.events)
        .unwrap();
    let notice = rx
        .recv_timeout(Duration::from_secs(1))
        .expect("schedule signal");
    assert!(matches!(notice, crate::events::BusMessage::Shared(_, event)
        if event["type"] == "schedule-run-updated"
            && event["scheduleId"] == "sched-obs"
            && event["runId"] == "run-1"
            && event.get("result").is_none()
    ));
    svc.events.unsubscribe(&subscription);
    lock_unpoisoned(&svc.schedule_state).in_flight.insert(
        "sched-obs".to_owned(),
        ActiveScheduleRun {
            run_id: "run-1".to_owned(),
            thread_id: "thread-obs-1".to_owned(),
            ..ActiveScheduleRun::default()
        },
    );
    svc.handle_schedule_bus_event(&json!({
        "type": "thread-runtime-events",
        "threadId": "thread-obs-1",
        "events": [
            { "type": "turn.started", "turnId": "a" },
            { "type": "turn.completed", "turnId": "a", "state": "completed" }
        ]
    }));
    let run1 = svc
        .db
        .execute_op("read_schedule_run", &json!({ "id": "run-1" }))
        .expect("read run-1");
    assert_eq!(run1["status"], json!("succeeded"));
    assert!(
        !lock_unpoisoned(&svc.schedule_state)
            .in_flight
            .contains_key("sched-obs")
    );

    // Insert a second running attempt and verify cancel_schedule_run cancels once then returns false.
    svc.db
        .execute_op(
            "insert_schedule_run",
            &json!({
                "run": {
                    "id": "run-2",
                    "scheduleId": "sched-obs",
                    "threadId": "thread-obs-2",
                    "scheduledFor": "2026-01-01T01:00:00.000Z",
                    "trigger": "scheduled",
                    "attempt": 1,
                    "iteration": 2,
                    "startedAt": "2026-01-01T01:00:00.000Z",
                    "status": "running",
                    "result": { "version": 1, "unread": true, "archivedAt": null }
                }
            }),
        )
        .expect("insert run-2");
    assert!(svc.cancel_schedule_run("run-2").expect("cancel run-2"));
    assert!(!svc.cancel_schedule_run("run-2").expect("idempotent false"));
    let run2 = svc
        .db
        .execute_op("read_schedule_run", &json!({ "id": "run-2" }))
        .expect("read run-2");
    assert_eq!(run2["status"], json!("cancelled"));

    // Targeted PR watch check fails cleanly on missing watch rather than ticking all watches.
    let missing_err = svc
        .check_pr_watch("missing-proj", 99)
        .expect_err("missing PR watch errors");
    assert!(missing_err.contains("missing-proj#99"));
    lease.release();
}

#[test]
fn notes_spooled_from_deleted_chats_are_captured_by_default() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    svc.db
        .update_shared_settings(&json!({"memory": {"enabled": true}}), None, &svc.events)
        .expect("enable memory");
    svc.db
        .execute_op(
            "spool_memory_capture",
            &json!({"threadId": "gone", "projectId": "p", "text": "Always use bun here",
                "createdAt": "2026-01-01T00:00:00.000Z"}),
        )
        .expect("spool");
    let stats = svc
        .run_memory_capture_pass(2_000_000_000_000)
        .expect("pass");
    assert_eq!(stats.spooled, 1);
}

mod housekeeping_tests {
    use super::super::housekeeping::HousekeepingReport;
    use super::*;

    const DAY: u64 = 86_400_000;
    const NOW: u64 = 2_000_000_000_000;

    fn host(dir: &Path) -> (Arc<DurableServices>, OwnerLease) {
        let (svc, lease) = test_services(dir);
        svc.db.arm_runtime_persistence_epoch().expect("arm");
        svc.db
            .upsert_project(
                &json!({"id":"p","name":"P","location":{"kind":"posix","path":"/tmp/p"}}),
                0,
                &svc.events,
            )
            .expect("project");
        (svc, lease)
    }

    fn thread(svc: &DurableServices, id: &str, extra: Value) {
        let mut row = json!({
            "id": id, "projectId": "p", "title": "T", "agentKind": "codex", "config": {},
            "status": "idle", "attention": "none",
            "createdAt": format_iso_ms(NOW - 90 * DAY), "updatedAt": format_iso_ms(NOW - 90 * DAY),
        });
        for (key, value) in extra.as_object().expect("fields") {
            row[key] = value.clone();
        }
        svc.db.upsert_thread(&row, 0, &svc.events).expect("thread");
    }

    fn done(at: u64) -> Value {
        json!({"done": true, "doneAt": format_iso_ms(at)})
    }

    fn archived(at: u64) -> Value {
        json!({"archived": true, "archivedAt": format_iso_ms(at)})
    }

    fn sweep(svc: &DurableServices, confirmed: bool) -> Result<HousekeepingReport, String> {
        svc.run_thread_housekeeping(NOW, &|_| Ok(confirmed))
    }

    fn remaining(svc: &DurableServices) -> Vec<String> {
        let rows = svc
            .db
            .execute_op("read_threads", &json!({}))
            .expect("threads");
        let mut ids: Vec<String> = rows
            .as_array()
            .expect("rows")
            .iter()
            .map(|row| row["id"].as_str().expect("id").to_owned())
            .collect();
        ids.sort();
        ids
    }

    #[test]
    fn archives_and_purges_exactly_at_the_retention_boundaries() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = host(tmp.path());
        thread(&svc, "done-due", done(NOW - 3 * DAY));
        thread(&svc, "done-early", done(NOW - 3 * DAY + 1));
        let mut starred = done(NOW - 30 * DAY);
        starred["starred"] = json!(true);
        thread(&svc, "done-starred", starred);
        thread(&svc, "open", json!({}));
        thread(&svc, "purge-due", archived(NOW - 30 * DAY));
        thread(&svc, "purge-early", archived(NOW - 30 * DAY + 1));
        let (_, rx) = svc.events.subscribe_v3(true);

        let report = sweep(&svc, true).expect("sweep");
        assert_eq!(report.archived, ["done-due"]);
        assert_eq!(report.purged, ["purge-due"]);
        assert_eq!(
            remaining(&svc),
            [
                "done-due",
                "done-early",
                "done-starred",
                "open",
                "purge-early"
            ]
        );
        assert!(rx.try_recv().is_ok());
    }

    #[test]
    fn keeps_rows_it_cannot_prove_safe_to_delete() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = host(tmp.path());
        thread(&svc, "old", archived(NOW - 60 * DAY));
        thread(&svc, "done", done(NOW - 60 * DAY));

        // A runtime that may still act.
        assert!(sweep(&svc, false).expect("sweep").purged.is_empty());
        let failed = svc.run_thread_housekeeping(NOW, &|_| Err("no supervisor".to_owned()));
        assert!(failed.expect("sweep").purged.is_empty());
        assert_eq!(remaining(&svc), ["done", "old"]);

        // Unreadable experiment ownership stops the whole sweep.
        let raw = rusqlite::Connection::open(tmp.path().join("state.sqlite")).expect("raw");
        raw.execute(
            "INSERT INTO app_state(key,value) VALUES('poracode-experiments-v1','{')",
            [],
        )
        .expect("corrupt");
        thread(&svc, "done-later", done(NOW - 60 * DAY));
        assert!(sweep(&svc, true).is_err());
        assert_eq!(remaining(&svc), ["done", "done-later", "old"]);
        let row = svc
            .db
            .execute_op("read_thread", &json!({"id": "done-later"}))
            .expect("row");
        assert_ne!(row["archived"], json!(true));

        // Experiment candidates are never touched by policy.
        raw.execute(
            "UPDATE app_state SET value=? WHERE key='poracode-experiments-v1'",
            [json!({"version":1,"state":{"experiments":{"e":{"id":"e","projectId":"p","candidates":[
                {"threadId":"old","agentKind":"codex","worktreeBranch":"a","worktreeOwnerToken":"a"},
                {"threadId":"done-later","agentKind":"codex","worktreeBranch":"b","worktreeOwnerToken":"b"}
            ]}}}})
            .to_string()],
        )
        .expect("experiment");
        let report = sweep(&svc, true).expect("sweep");
        assert!(report.purged.is_empty());
        assert!(!report.archived.contains(&"done-later".to_owned()));
        assert!(remaining(&svc).contains(&"old".to_owned()));
    }

    #[test]
    fn archived_threads_are_announced_before_the_purge_stops_runtimes() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = host(tmp.path());
        thread(&svc, "done-due", done(NOW - 3 * DAY));
        thread(&svc, "purge-due", archived(NOW - 30 * DAY));
        let (_, events) = svc.events.subscribe();
        let changes = || -> Vec<(Value, bool)> {
            let frames = events.try_iter().map(|(_, frame)| {
                serde_json::from_str::<Value>(&frame).expect("frame")["event"].clone()
            });
            frames
                .filter(|event| event["type"] == "remote-threads-changed")
                .map(|event| (event["threadIds"].clone(), event["deleted"] == true))
                .collect()
        };
        let during = std::cell::RefCell::new(Vec::new());
        svc.run_thread_housekeeping(NOW, &|_| {
            during.borrow_mut().extend(changes());
            Ok(true)
        })
        .expect("sweep");
        assert_eq!(during.into_inner(), [(json!(["done-due"]), false)]);
        assert_eq!(changes(), [(json!(["purge-due"]), true)]);
    }

    #[test]
    fn a_thread_unarchived_during_the_close_survives() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = host(tmp.path());
        thread(&svc, "old", archived(NOW - 60 * DAY));
        let report = svc
            .run_thread_housekeeping(NOW, &|id| {
                thread(&svc, id, json!({"archived": false}));
                Ok(true)
            })
            .expect("sweep");
        assert!(report.purged.is_empty());
        assert_eq!(remaining(&svc), ["old"]);
    }

    #[test]
    fn zero_days_turns_off_automatic_archiving() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = host(tmp.path());
        svc.db
            .update_shared_settings(&json!({"autoArchiveDoneAfterDays": 0}), None, &svc.events)
            .expect("settings");
        thread(&svc, "done", done(NOW - 60 * DAY));
        assert_eq!(
            sweep(&svc, true).expect("sweep"),
            HousekeepingReport::default()
        );
    }

    fn archived_in_worktree(at: u64, path: &str, branch: &str) -> Value {
        json!({
            "archived": true,
            "archivedAt": format_iso_ms(at),
            "worktreePath": path,
            "worktreeBranch": branch,
        })
    }

    fn worktrees_reply(extra: &[(&str, &str)]) -> Value {
        let mut worktrees = vec![json!({ "path": "/tmp/p", "branch": "main", "isMain": true })];
        for (path, branch) in extra {
            worktrees.push(json!({ "path": path, "branch": branch, "isMain": false }));
        }
        json!({ "worktrees": worktrees })
    }

    #[test]
    fn purging_last_archived_thread_removes_owned_worktree_and_branch() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = host(tmp.path());
        let wt_path = "/tmp/p-wt-sole";
        thread(
            &svc,
            "sole",
            archived_in_worktree(NOW - 60 * DAY, wt_path, "feat/sole"),
        );

        let calls = std::cell::RefCell::new(Vec::<(String, Value)>::new());
        let supervisor = |method: &str, payload: Value| {
            calls.borrow_mut().push((method.to_owned(), payload));
            let reply = match method {
                "gitListWorktrees" => worktrees_reply(&[(wt_path, "feat/sole")]),
                _ => Value::Null,
            };
            Some(Ok(reply))
        };

        let report = svc
            .run_thread_housekeeping_with(NOW, &|_| Ok(true), &supervisor, &|_, _| Ok(()))
            .expect("sweep");
        assert_eq!(report.purged, ["sole"]);
        assert!(remaining(&svc).is_empty());

        let methods: Vec<String> = calls
            .borrow()
            .iter()
            .map(|(method, _)| method.clone())
            .collect();
        assert!(methods.contains(&"gitRemoveWorktree".to_owned()));
        assert!(methods.contains(&"gitDeleteBranch".to_owned()));
        let remove_payload = calls
            .borrow()
            .iter()
            .find(|(method, _)| method == "gitRemoveWorktree")
            .map(|(_, payload)| payload.clone())
            .expect("gitRemoveWorktree payload");
        assert_eq!(remove_payload["path"], wt_path);
        assert_eq!(remove_payload["expectedBranch"], "feat/sole");
    }

    #[test]
    fn purging_archived_thread_keeps_shared_worktree_until_last_owner_is_purged() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = host(tmp.path());
        let shared_wt = "/tmp/p-wt-shared";
        let both_due_wt = "/tmp/p-wt-both-due";
        thread(
            &svc,
            "shared-due",
            archived_in_worktree(NOW - 60 * DAY, shared_wt, "feat/shared"),
        );
        thread(
            &svc,
            "shared-fresh",
            archived_in_worktree(NOW - 5 * DAY, shared_wt, "feat/shared"),
        );
        thread(
            &svc,
            "both-1",
            archived_in_worktree(NOW - 60 * DAY, both_due_wt, "feat/both"),
        );
        thread(
            &svc,
            "both-2",
            archived_in_worktree(NOW - 60 * DAY, both_due_wt, "feat/both"),
        );

        let removed_paths = std::cell::RefCell::new(Vec::<String>::new());
        let supervisor = |method: &str, payload: Value| {
            if method == "gitRemoveWorktree"
                && let Some(path) = payload["path"].as_str()
            {
                removed_paths.borrow_mut().push(path.to_owned());
            }
            let reply = match method {
                "gitListWorktrees" => {
                    worktrees_reply(&[(shared_wt, "feat/shared"), (both_due_wt, "feat/both")])
                }
                _ => Value::Null,
            };
            Some(Ok(reply))
        };

        let report = svc
            .run_thread_housekeeping_with(NOW, &|_| Ok(true), &supervisor, &|_, _| Ok(()))
            .expect("sweep");
        assert_eq!(report.purged.len(), 3);
        assert_eq!(remaining(&svc), ["shared-fresh"]);
        assert_eq!(removed_paths.into_inner(), [both_due_wt]);
    }

    #[test]
    fn unarchiving_during_close_skips_worktree_removal() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = host(tmp.path());
        let wt_path = "/tmp/p-wt-unarchived";
        thread(
            &svc,
            "old",
            archived_in_worktree(NOW - 60 * DAY, wt_path, "feat/old"),
        );

        let removed = std::cell::Cell::new(false);
        let supervisor = |method: &str, _: Value| {
            if method == "gitRemoveWorktree" {
                removed.set(true);
            }
            Some(Ok(Value::Null))
        };

        let report = svc
            .run_thread_housekeeping_with(
                NOW,
                &|id| {
                    thread(&svc, id, json!({"archived": false}));
                    Ok(true)
                },
                &supervisor,
                &|_, _| Ok(()),
            )
            .expect("sweep");
        assert!(report.purged.is_empty());
        assert!(!removed.get());
        assert_eq!(remaining(&svc), ["old"]);
    }

    #[test]
    fn failed_worktree_removal_keeps_archived_row_for_retry() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = host(tmp.path());
        let wt_path = "/tmp/p-wt-locked";
        thread(
            &svc,
            "locked",
            archived_in_worktree(NOW - 60 * DAY, wt_path, "feat/locked"),
        );

        let supervisor = |method: &str, _: Value| {
            Some(match method {
                "gitListWorktrees" => Ok(worktrees_reply(&[(wt_path, "feat/locked")])),
                "gitRemoveWorktree" => Err(crate::command::CommandError::new(
                    500,
                    "supervisor_error",
                    "directory locked",
                )),
                _ => Ok(Value::Null),
            })
        };

        let report = svc
            .run_thread_housekeeping_with(NOW, &|_| Ok(true), &supervisor, &|_, _| Ok(()))
            .expect("sweep");
        assert!(report.purged.is_empty());
        assert_eq!(remaining(&svc), ["locked"]);
    }

    /// Nobody is asked before a purge, so it must never confirm a loss.
    #[test]
    fn unpushed_work_in_a_repository_keeps_the_archived_thread_and_its_folder() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease) = host(tmp.path());
        let folder = tmp.path().join("trees/fix");
        std::fs::create_dir_all(folder.join("api")).expect("folder");
        let folder = folder.to_str().expect("path");
        thread(
            &svc,
            "several",
            archived_in_worktree(NOW - 60 * DAY, folder, "fix"),
        );
        let row = serde_json::from_value(json!({
            "worktreePath": folder, "repositoryId": "api", "projectId": "p", "name": "api",
            "locationKind": "posix", "sourcePath": "/tmp/p/api",
            "checkoutPath": format!("{folder}/api"), "branch": "fix", "createdByUs": true,
            "state": "ready",
        }))
        .expect("row");
        svc.db.save_worktree_repositories(&[row]).expect("saved");

        let at_risk = std::cell::Cell::new(true);
        let calls = std::cell::RefCell::new(Vec::<String>::new());
        let supervisor = |method: &str, payload: Value| {
            calls.borrow_mut().push(method.to_owned());
            assert!(payload["confirmedRepositoryWork"].is_null());
            Some(match method {
                "checkThreadFolder" if at_risk.get() => Err(crate::command::CommandError::new(
                    409,
                    "repository_work_at_risk",
                    "api",
                )),
                "checkThreadFolder" => Ok(json!({ "workAtRisk": false })),
                "removeThreadFolder" => Ok(json!([])),
                _ => Ok(Value::Null),
            })
        };
        let sweep = || {
            svc.run_thread_housekeeping_with(NOW, &|_| Ok(true), &supervisor, &|_, _| Ok(()))
                .expect("sweep")
                .purged
        };
        assert!(sweep().is_empty());
        assert_eq!(remaining(&svc), ["several"]);
        let removes = |calls: &[String]| calls.iter().any(|method| method.contains("emove"));
        assert!(!removes(&calls.borrow()));

        at_risk.set(false);
        assert_eq!(sweep(), ["several"]);
        assert!(calls.borrow().iter().any(|m| m == "removeThreadFolder"));
        assert!(!calls.borrow().iter().any(|m| m == "gitRemoveWorktree"));
    }
}

#[test]
fn project_rows_saved_with_a_verbatim_prefix_match_their_folder_after_startup() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let location = |path: &str| json!({ "kind": "windows", "path": path });
    let old = json!({ "project": {
        "id": "p", "name": "P", "createdAt": "2026-01-01T00:00:00.000Z",
        "location": location(r"\\?\C:\work\app"),
    }, "sortOrder": 0 });
    svc.db.execute_op("upsert_project", &old).expect("old row");

    svc.start_background_loops().expect("start");

    let found = svc
        .db
        .execute_op(
            "read_project_by_location",
            &json!({ "location": location(r"C:\work\app") }),
        )
        .expect("lookup");
    assert_eq!(found["id"], "p");
    svc.shutdown();
}
