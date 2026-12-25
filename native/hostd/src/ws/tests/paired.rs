use super::*;
use crate::{
    app_controls::{AppControlsMcpServer, McpThreadIdentity},
    db::EmbeddedDb,
};
use uuid::Uuid;

impl TestPair {
    fn send_json(&mut self, value: Value) {
        self.send(&masked_frame(
            true,
            OP_TEXT,
            value.to_string().as_bytes(),
            true,
        ));
    }
    fn receive_json(&mut self) -> Value {
        let (opcode, bytes) = self.read_server_frame();
        assert_eq!(opcode, OP_TEXT);
        serde_json::from_slice(&bytes).expect("JSON server frame")
    }
    fn barrier(&mut self) {
        self.send_json(json!({"type":"ping","id":"barrier"}));
        let reply = self.receive_json();
        assert_eq!(reply["type"], "pong", "{reply}");
        assert_eq!(reply["id"], "barrier");
    }
    fn finish(&mut self) {
        self.send(&masked_frame(true, OP_CLOSE, b"", true));
        self.join();
    }
}

fn options() -> WsConnectionOptions {
    WsConnectionOptions {
        scopes: HashSet::from(["session:read".into(), "session:operate".into()]),
        ..Default::default()
    }
}

fn fixture() -> (tempfile::TempDir, Arc<EmbeddedDb>) {
    let dir = tempfile::tempdir().expect("temporary database directory");
    let path = dir.path().join("state.sqlite");
    let db = Arc::new(EmbeddedDb::open(&path).expect("open database"));
    rusqlite::Connection::open(path).expect("open fixture connection").execute_batch("
        INSERT INTO projects(id,name,location_kind,location_path,created_at)
          VALUES ('p','test','posix','/tmp','2026-01-01');
        INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
          VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');").expect("seed project and thread");
    (dir, db)
}

#[test]
fn browser_watch_refresh_input_unwatch_and_live_only_frames() {
    let bus = Arc::new(EventBus::new());
    let (tx, rx) = std::sync::mpsc::channel();
    let mut opts = options();
    opts.native_request = Some(Arc::new(move |op, payload| {
        tx.send((op.to_owned(), payload))
            .expect("record browser request");
        Ok(Value::Null)
    }));
    let mut pair = spawn_pair_options(bus.clone(), None, None, opts);
    for expected in ["browser-watch-start", "browser-refresh"] {
        pair.send_json(json!({"type":"browser-watch"}));
        pair.barrier();
        assert_eq!(rx.try_recv().expect("browser request").0, expected);
    }
    for msg in [
        json!({"type":"browser-state","state":{"tabs":[],"activeTabId":null}}),
        json!({"type":"browser-frame","data":"anBlZw==","tabId":"tab","metadata":{
            "deviceWidth":100,"deviceHeight":100,"pageScaleFactor":1,
            "offsetTop":0,"scrollOffsetX":0,"scrollOffsetY":0
        }}),
        json!({"type":"browser-mirror-status","status":{"status":"active","tabId":"tab"}}),
    ] {
        bus.publish(msg.clone());
        assert_eq!(pair.receive_json(), msg);
    }
    for input in [
        json!({"kind":"tap","x":11,"y":22}),
        json!({"kind":"scroll","x":11,"y":22,"deltaX":0,"deltaY":10}),
        json!({"kind":"insert-text","text":"example"}),
        json!({"kind":"key","key":"enter"}),
    ] {
        pair.send_json(json!({"type":"browser-input","input":input}));
        pair.barrier();
        assert_eq!(
            rx.try_recv().expect("browser input"),
            ("browser-input".into(), input)
        );
    }
    pair.send_json(json!({"type":"browser-input","input":{"kind":"tap","x":"bad"}}));
    pair.send_json(json!({"type":"browser-unwatch"}));
    pair.barrier();
    assert_eq!(
        rx.try_recv().expect("stop watching").0,
        "browser-watch-stop"
    );
    bus.publish(json!({"type":"browser-frame","data":"private"}));
    pair.barrier();
    assert_eq!(bus.remote_seq(), 0);
    assert_eq!(bus.current_seq(), 0);
    pair.send_json(json!({"type":"browser-watch"}));
    pair.barrier();
    pair.finish();
    assert_eq!(
        rx.try_recv().expect("start watching").0,
        "browser-watch-start"
    );
    assert_eq!(
        rx.try_recv().expect("disconnect cleanup").0,
        "browser-watch-stop"
    );
}

#[test]
fn two_browser_watchers_share_one_screencast_and_only_last_disconnect_stops_it() {
    let bus = Arc::new(EventBus::new());
    let (tx, rx) = std::sync::mpsc::channel();
    let mut opts = options();
    opts.native_request = Some(Arc::new(move |op, _| {
        tx.send(op.to_owned()).expect("record browser request");
        Ok(Value::Null)
    }));
    let mut first = spawn_pair_options(bus.clone(), None, None, opts.clone());
    let mut second = spawn_pair_options(bus.clone(), None, None, opts);
    for pair in [&mut first, &mut second] {
        pair.send_json(json!({"type":"browser-watch"}));
        pair.barrier();
    }
    assert_eq!(
        rx.try_recv().expect("start screencast"),
        "browser-watch-start"
    );
    assert_eq!(
        rx.try_recv().expect("refresh screencast"),
        "browser-refresh"
    );
    first.finish();
    assert!(rx.try_recv().is_err());
    let state = json!({"type":"browser-state","state":{"tabs":[],"activeTabId":null}});
    bus.publish(state.clone());
    assert_eq!(second.receive_json(), state);
    second.finish();
    assert_eq!(
        rx.try_recv().expect("stop screencast"),
        "browser-watch-stop"
    );
}

#[test]
fn standalone_browser_unavailable_and_read_only_input_refused() {
    let mut opts = options();
    opts.scopes.remove("session:operate");
    let input = br#"{"type":"browser-input","input":{"kind":"key","key":"enter"}}"#;
    assert!(crate::ws_scoping::validate_inbound_ws_message(input, &opts.scopes).is_err());
    let mut pair = spawn_pair_options(Arc::new(EventBus::new()), None, None, opts);
    pair.send_json(json!({"type":"browser-watch"}));
    let frame = pair.receive_json();
    assert_eq!(frame["type"], "browser-mirror-status");
    assert_eq!(frame["status"]["status"], "unavailable");
    pair.finish();
}

#[test]
fn vision_watch_streams_one_frame_and_unwatch_drops_inflight_read() {
    let (_dir, db) = fixture();
    let (tx, rx) = std::sync::mpsc::channel();
    let (release, wait) = std::sync::mpsc::channel();
    let wait = Mutex::new(wait);
    let mut opts = options();
    opts.notice_db = Some(db);
    opts.native_request = Some(Arc::new(move |op, payload| {
        assert_eq!(op, "agent-vision");
        assert_eq!(
            payload,
            json!({"threadId":"t","preview":true,"streaming":true})
        );
        tx.send(()).expect("record vision request");
        wait.lock()
            .expect("vision receiver lock")
            .recv_timeout(Duration::from_secs(5))
            .expect("vision response")
    }));
    let mut pair = spawn_pair_options(Arc::new(EventBus::new()), None, None, opts);
    for (thread, version) in [("t", 2), ("missing", 1), ("t", 1)] {
        pair.send_json(
            json!({"type":"agent-vision-watch","threadId":thread,"watchId":"v","version":version}),
        );
    }
    rx.recv_timeout(Duration::from_secs(3))
        .expect("initial vision request");
    let vision = json!({
        "version":1,"streamVersion":1,"source":"browser","toolName":"preview",
        "status":"running","updatedAt":1,"image":"data:image/jpeg;base64,anBlZw=="
    });
    release
        .send(Ok(vision.clone()))
        .expect("return vision frame");
    assert_eq!(
        pair.receive_json(),
        json!({"type":"agent-vision-frame","watchId":"v","vision":vision})
    );
    rx.recv_timeout(Duration::from_secs(3))
        .expect("next vision request");
    pair.send_json(json!({"type":"agent-vision-unwatch","watchId":"v"}));
    pair.barrier();
    release
        .send(Ok(Value::Null))
        .expect("finish cancelled request");
    pair.send_json(
        json!({"type":"agent-vision-watch","threadId":"t","watchId":"replacement","version":1}),
    );
    rx.recv_timeout(Duration::from_secs(3))
        .expect("new watch request");
    release.send(Ok(Value::Null)).expect("return empty frame");
    assert_eq!(
        pair.receive_json(),
        json!({"type":"agent-vision-frame","watchId":"replacement","vision":null})
    );
    pair.send_json(json!({"type":"agent-vision-unwatch","watchId":"replacement"}));
    pair.barrier();
    pair.finish();
}

#[test]
fn vision_watch_keeps_its_frame_when_a_shell_request_fails() {
    let (_dir, db) = fixture();
    let vision = |n: u64| {
        json!({
            "version":1,"streamVersion":1,"source":"browser","toolName":"click",
            "status":"running","updatedAt":n,"image":"data:image/jpeg;base64,anBlZw=="
        })
    };
    let answers = Mutex::new(std::collections::VecDeque::from([
        Ok(vision(1)),
        Err("shell busy".to_owned()),
        Ok(vision(2)),
    ]));
    let mut opts = options();
    opts.notice_db = Some(db);
    opts.native_request = Some(Arc::new(move |_, _| {
        let mut answers = answers.lock().expect("answers lock");
        answers.pop_front().unwrap_or(Ok(Value::Null))
    }));
    let mut pair = spawn_pair_options(Arc::new(EventBus::new()), None, None, opts);
    pair.send_json(json!({"type":"agent-vision-watch","threadId":"t","watchId":"v","version":1}));
    // The failure sends nothing; an answered empty view still clears it.
    for expected in [vision(1), vision(2), Value::Null] {
        assert_eq!(pair.receive_json()["vision"], expected);
    }
    pair.send_json(json!({"type":"agent-vision-unwatch","watchId":"v"}));
    pair.barrier();
    pair.finish();
}

#[test]
fn vision_watch_clears_its_frame_when_the_shell_never_answers() {
    let (_dir, db) = fixture();
    let vision = json!({
        "version":1,"streamVersion":1,"source":"browser","toolName":"click",
        "status":"running","updatedAt":1,"image":"data:image/jpeg;base64,anBlZw=="
    });
    let answer = Mutex::new(Some(vision.clone()));
    let mut opts = options();
    opts.notice_db = Some(db);
    opts.native_request = Some(Arc::new(move |_, _| {
        let mut answer = answer.lock().expect("answer lock");
        answer.take().ok_or_else(|| "shell gone".to_owned())
    }));
    let mut pair = spawn_pair_options(Arc::new(EventBus::new()), None, None, opts);
    pair.send_json(json!({"type":"agent-vision-watch","threadId":"t","watchId":"v","version":1}));
    for expected in [vision, Value::Null] {
        assert_eq!(pair.receive_json()["vision"], expected);
    }
    pair.send_json(json!({"type":"agent-vision-unwatch","watchId":"v"}));
    pair.barrier();
    pair.finish();
}

#[test]
fn paired_replay_has_every_type_and_no_internal_sequence_holes() {
    let bus = Arc::new(EventBus::new());
    let mut opts = options();
    opts.notices_capable = true;
    let mut pair = spawn_pair_options(bus.clone(), None, None, opts);
    for (idx, kind) in crate::ws_scoping::REMOTELY_CONSUMED_EVENT_TYPES
        .iter()
        .enumerate()
    {
        for private in [
            "thread-upserted",
            "thread-deleted",
            "terminal-osc",
            "cross-host-thread-grants-retired",
            "settings-updated",
            "unknown",
        ] {
            bus.publish(json!({"type":private,"threadId":"t"}));
        }
        bus.publish(json!({"type":kind,"threadId":"t"}));
        let event = pair.receive_json();
        assert_eq!(event["event"]["type"], *kind, "{event}");
        assert_eq!(event["seq"], idx + 1);
    }
    pair.finish();
    let last = crate::ws_scoping::REMOTELY_CONSUMED_EVENT_TYPES.len() as u64;
    assert_eq!(bus.remote_seq(), last);
    assert_eq!(bus.claim_stream_epoch("s", None, false), None);
    assert_eq!(bus.claim_stream_epoch("s", None, true), None);
    assert_eq!(
        bus.claim_stream_epoch("s", None, true),
        Some(bus.remote_epoch())
    );
    let mut switched = spawn_pair_with(bus.clone(), Some(last - 3), Some(bus.epoch()));
    assert_eq!(switched.receive_json()["reason"], "epoch_mismatch");
    switched.finish();
    let mut reconnect = spawn_pair_with(bus.clone(), Some(last - 3), Some(bus.remote_epoch()));
    for seq in last - 2..=last {
        let frame = reconnect.receive_json();
        assert_eq!(frame["seq"], seq);
        assert!(crate::ws_scoping::is_remotely_consumed_event(
            &frame["event"]
        ));
    }
    reconnect.barrier();
    reconnect.finish();
}

#[test]
fn git_bundles_require_exact_interest_on_live_and_replayed_frames() {
    let bus = Arc::new(EventBus::new());
    let mut viewer = spawn_pair_options(bus.clone(), None, None, options());
    let mut reviewer = spawn_pair_options(bus.clone(), None, None, options());
    reviewer.send_json(json!({"type":"git-state-interests","interests":[{
        "kind":"pull-request","projectId":"p","prNumber":4,"includeReviewBundle":true
    }]}));
    reviewer.barrier();
    let requested = ["pr", "1:h", "1:p", "1:4"].join("\0");
    let other = ["pr", "1:h", "1:p", "2:42"].join("\0");
    let bundle = json!({"diff":"review","files":["a"],"reviewThreads":[1],"freshness":{}});
    bus.publish(json!({"type":"remote-threads-changed","threadIds":["t"]}));
    bus.publish(json!({"type":"remote-git-state","patch":{"pullRequests":{
        (requested.clone()):bundle,(other.clone()):bundle
    }}}));
    assert_eq!(viewer.receive_json()["seq"], 1);
    assert_eq!(reviewer.receive_json()["seq"], 1);
    let redacted = viewer.receive_json();
    assert_eq!(
        redacted["event"]["patch"]["pullRequests"][&requested],
        json!({"freshness":{}})
    );
    let full = reviewer.receive_json();
    assert_eq!(full["event"]["patch"]["pullRequests"][&requested], bundle);
    assert_eq!(
        full["event"]["patch"]["pullRequests"][&other],
        json!({"freshness":{}})
    );
    viewer.finish();
    reviewer.finish();
    let mut replay = spawn_pair_with(bus.clone(), Some(1), Some(bus.remote_epoch()));
    assert_eq!(replay.receive_json(), redacted);
    replay.finish();
}

#[test]
fn relay_requires_grant_matches_socket_and_cancels_on_retirement() {
    let (dir, db) = fixture();
    let bus = Arc::new(EventBus::new());
    let server = Arc::new(AppControlsMcpServer::new(
        "test".into(),
        "1".into(),
        db.clone(),
        bus.clone(),
        Arc::new(
            crate::settings_authority::SettingsAuthority::open(dir.path()).expect("open settings"),
        ),
        None,
    ));
    let nonce = Uuid::new_v4().to_string();
    let mut opts = options();
    opts.relay_nonce = Some(nonce.clone());
    let mut pair = spawn_pair_options(bus.clone(), None, None, opts);
    let grant = Uuid::new_v4().to_string();
    let registration = json!({"targetThreadId":"t","sourceHostId":"origin","sourceThreadId":"source","grantId":grant,"socketNonce":nonce,"responder":"relay","ttlMs":300000});
    assert!(bus.relay.register("other", registration.clone()).is_none());
    let reference = bus
        .relay
        .register(TEST_SESSION_ID, registration.clone())
        .expect("register relay");
    assert!(reference.starts_with("xhost-thread-read:v2."));
    let args = json!({"threadId":reference,"limit":1,"before":4});
    let identity = McpThreadIdentity {
        thread_id: Some("t".into()),
        ..Default::default()
    };
    assert!(
        server
            .dispatch_tool("read_thread", &args, &identity)
            .is_err()
    );
    let input = json!({"threadId":"t","segments":[{"kind":"thread","threadId":reference}]});
    let delivery = bus
        .relay
        .stage(&db, &input)
        .expect("stage grants")
        .expect("staged delivery");
    assert!(
        server
            .dispatch_tool("read_thread", &args, &identity)
            .is_err()
    );
    db.execute_op(
        "cross_host_grants",
        &json!({"receivingThreadId":"t","grantId":delivery,"action":"activate"}),
    )
    .expect("activate grants");
    let disabled = McpThreadIdentity {
        thread_id: Some("t".into()),
        disabled_tools: vec!["read_thread".into()],
        ..Default::default()
    };
    assert!(
        server
            .dispatch_tool("read_thread_history", &args, &disabled)
            .expect_err("disabled tool")
            .contains("disabled")
    );
    let start = || {
        let (server, args, identity) = (server.clone(), args.clone(), identity.clone());
        std::thread::spawn(move || server.dispatch_tool("read_thread", &args, &identity))
    };
    let read = start();
    let request = pair.receive_json();
    assert_eq!(request["type"], "cross-host-read-request");
    assert_eq!(request["reference"], reference);
    assert_eq!(request["grantId"], grant);
    assert_eq!(request["limit"], 1);
    let page = json!({"threadId":reference,"messageCount":1,"items":[{"role":"assistant","type":"assistant_message","state":"completed","itemId":"1","text":"answer"}]});
    assert_eq!(request["sourceHostId"], "origin");
    assert_eq!(request["sourceThreadId"], "source");
    // CrossHostThreadReadRelayClient.reply echoes the bound reference, not the
    // source identifiers. Both source fields are request-only.
    let result = json!({
        "type":"cross-host-read-result","requestId":request["requestId"],
        "targetThreadId":"t","reference":reference,"grantId":grant,
        "outcome":{"status":"ok","page":page}
    });
    for (field, value) in [
        ("sourceHostId", "imposter".to_owned()),
        ("targetThreadId", "different".to_owned()),
        ("grantId", Uuid::new_v4().to_string()),
        ("reference", format!("{reference}x")),
    ] {
        let mut forged = result.clone();
        forged[field] = json!(value);
        forged["outcome"]["page"]["items"][0]["text"] = json!("bad");
        pair.send_json(forged);
    }
    pair.barrier();
    assert!(!read.is_finished());
    pair.send_json(result.clone());
    assert_eq!(
        read.join()
            .expect("read thread joined")
            .expect("relay response"),
        page
    );
    for (code, message) in [
        ("401", "refused access"),
        ("403", "refused access"),
        ("404", "no longer exists"),
        ("409", "complete thread history"),
        ("500", "could not read"),
        ("timeout", "timed out"),
        ("cancelled", "cancelled"),
        ("unavailable", "could not be read"),
    ] {
        let read = start();
        let mut failure = result.clone();
        failure["requestId"] = pair.receive_json()["requestId"].clone();
        failure["outcome"] = json!({"status":"error","code":code});
        pair.send_json(failure);
        assert!(
            read.join()
                .expect("read thread joined")
                .expect_err("relay error")
                .contains(message)
        );
    }
    let rejected = start();
    let mut oversized = result.clone();
    oversized["requestId"] = pair.receive_json()["requestId"].clone();
    oversized["outcome"]["page"]["items"][0]["text"] = json!("x".repeat(2002));
    pair.send_json(oversized);
    assert!(rejected.join().expect("rejected read joined").is_err());
    let cancelled = start();
    let request = pair.receive_json();
    bus.publish(json!({"type":"cross-host-thread-grants-retired","threadId":"t"}));
    assert_eq!(
        pair.receive_json(),
        json!({"type":"cross-host-read-cancel","requestId":request["requestId"],"grantId":grant})
    );
    assert!(
        cancelled
            .join()
            .expect("cancelled read joined")
            .expect_err("retired grant")
            .contains("cancelled")
    );
    let disconnected = start();
    assert_eq!(pair.receive_json()["type"], "cross-host-read-request");
    pair.finish();
    assert!(
        disconnected
            .join()
            .expect("disconnected read joined")
            .is_err()
    );
    assert!(bus.relay.register(TEST_SESSION_ID, registration).is_none());
}
