use super::*;
use crate::socket::PrivateClone as _;

#[test]
fn failed_delivery_worker_closes_socket_and_unsubscribes() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let mut client = TcpStream::connect(listener.local_addr().expect("addr")).expect("connect");
    client
        .set_read_timeout(Some(Duration::from_secs(2)))
        .expect("timeout");
    let (server, _) = listener.accept().expect("accept");
    let closed = Arc::new(AtomicBool::new(false));
    let outbound = Mutex::new(WsOutbound {
        vision: Default::default(),
        stream: server.into(),
        outbound: Vec::new(),
        outbound_pos: 0,
        flushed_bytes: 0,
        max_outbound_bytes: MAX_RETAINED_OUTBOUND_CAPACITY * 4,
        permessage_deflate: false,
        closed: false,
        closed_flag: Arc::clone(&closed),
        revoked: Arc::new(AtomicBool::new(false)),
        wake: None,
        deflate_encoder: None,
        desktop_internal: false,
        local_admin: false,
        notice_gate: NoticeGate::new(true, None),
        catalog_changes_bounded: false,
        events_sent_seq: 0,
        desktop_sent_seq: 0,
        pending_shared: BTreeMap::new(),
        pending_desktop: BTreeMap::new(),
        thread_interests: None,
        git_interests: None,
        terminal_watches: HashMap::new(),
        pending_v2_baselines: HashMap::new(),
        watched_threads: Default::default(),
        deliveries: Default::default(),
    });
    let bus = EventBus::new();
    let sub = bus.subscribe_v3_sink_and_plan(false, None, None, None, Arc::new(|_, _| {}));
    assert_eq!(bus.subscriber_count(), 1);
    let failure = Err::<(), _>(std::io::Error::other("worker unavailable"));
    assert!(require_delivery_worker(failure, &outbound, &bus, &sub.connection_id).is_none());
    assert!(closed.load(Ordering::Acquire));
    assert_eq!(bus.subscriber_count(), 0);
    assert_eq!(client.read(&mut [0u8; 1]).expect("closed socket"), 0);
}

#[cfg(any(unix, windows))]
#[test]
fn listener_wakes_for_connections_and_shutdown_without_a_loopback_dial() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    listener.set_nonblocking(true).expect("nonblocking");
    let wake = WsWake::new().expect("wake");
    let _peer = TcpStream::connect(listener.local_addr().expect("addr")).expect("connect");
    assert!(wake.wait_listener(&listener));
    let _accepted = listener.accept().expect("accept");
    wake.sender().notify();
    assert!(!wake.wait_listener(&listener));
    assert_eq!(
        listener.accept().expect_err("no shutdown dial").kind(),
        std::io::ErrorKind::WouldBlock
    );
}

fn loopback_outbound() -> (TcpStream, WsOutbound) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let client = TcpStream::connect(listener.local_addr().expect("addr")).expect("connect");
    let (server, _) = listener.accept().expect("accept");
    let out = WsOutbound {
        vision: Default::default(),
        stream: server.into(),
        outbound: Vec::new(),
        outbound_pos: 0,
        flushed_bytes: 0,
        max_outbound_bytes: MAX_RETAINED_OUTBOUND_CAPACITY * 4,
        permessage_deflate: false,
        closed: false,
        closed_flag: Arc::new(AtomicBool::new(false)),
        revoked: Arc::new(AtomicBool::new(false)),
        wake: None,
        deflate_encoder: None,
        desktop_internal: false,
        local_admin: false,
        notice_gate: NoticeGate::new(true, None),
        catalog_changes_bounded: false,
        events_sent_seq: 0,
        desktop_sent_seq: 0,
        pending_shared: BTreeMap::new(),
        pending_desktop: BTreeMap::new(),
        thread_interests: None,
        git_interests: None,
        terminal_watches: HashMap::new(),
        pending_v2_baselines: HashMap::new(),
        watched_threads: Default::default(),
        deliveries: Default::default(),
    };
    (client, out)
}

#[test]
fn terminal_watch_capacity_allows_replacement_and_release() {
    let (mut client, out) = loopback_outbound();
    client
        .set_read_timeout(Some(Duration::from_secs(3)))
        .expect("timeout");
    let outbound = Arc::new(Mutex::new(out));
    let options = WsConnectionOptions {
        scopes: HashSet::from(["terminal:read".to_owned()]),
        ..Default::default()
    };
    let limit = crate::ws_scoping::MAX_TERMINAL_WATCHES_PER_CLIENT;
    for index in 0..limit {
        assert!(handle_terminal_watch_msg(
            &outbound,
            &format!("t{index}"),
            None,
            &options
        ));
    }
    assert!(handle_terminal_watch_msg(
        &outbound, "overflow", None, &options
    ));
    assert_eq!(lock_outbound(&outbound).terminal_watches.len(), limit);
    let sync = crate::ws_scoping::TerminalCursorSyncRequest {
        version: 2,
        watch_id: "watch".to_owned(),
        max_chunk_bytes: None,
        max_window_bytes: None,
        resume: None,
    };
    assert!(handle_terminal_watch_msg(
        &outbound,
        "overflow",
        Some(sync.clone()),
        &options
    ));
    let expected = json!({
        "type": "terminal-watch-result", "id": "overflow",
        "cursorSync": {
            "version": 1, "watchId": "watch",
            "result": {
                "status": "error", "code": "unavailable",
                "retryable": true, "reason": "client-watch-capacity"
            }
        }
    });
    let frame = encode_ws_frame(OP_TEXT, expected.to_string().as_bytes(), false);
    let mut received = vec![0; frame.len()];
    client.read_exact(&mut received).expect("capacity response");
    assert_eq!(received, frame);
    // An existing ID is admitted even at capacity. Without a supervisor,
    // the reliable replacement fails as unavailable and releases the ID.
    assert!(handle_terminal_watch_msg(
        &outbound,
        "t0",
        Some(sync),
        &options
    ));
    assert!(!lock_outbound(&outbound).terminal_watches.contains_key("t0"));
    let bus = EventBus::new();
    assert!(handle_text(
        &outbound,
        br#"{"type":"terminal-unwatch","id":"t1"}"#,
        &bus,
        "connection",
        &options
    ));
    assert!(handle_terminal_watch_msg(
        &outbound, "overflow", None, &options
    ));
    let out = lock_outbound(&outbound);
    assert!(out.terminal_watches.contains_key("overflow"));
    assert!(!out.terminal_watches.contains_key("t1"));
    assert!(
        out.watched_threads
            .lock()
            .expect("watched")
            .contains_key("overflow")
    );
}

#[test]
fn terminal_baseline_releases_sent_chunk_text_before_ack() {
    let (_client, mut out) = loopback_outbound();
    out.pending_v2_baselines.insert(
        "terminal".to_owned(),
        PendingV2Baseline {
            terminal_id: "terminal".to_owned(),
            watch_id: "watch".to_owned(),
            process_state: "running".to_owned(),
            chunks: baseline_chunks(0, "abcdefghijkl", 4, &SnapshotSpans::default()),
            max_window_bytes: 4,
            ..PendingV2Baseline::default()
        },
    );
    assert!(out.flush_v2_baseline("terminal"));
    let pending = &out.pending_v2_baselines["terminal"];
    assert_eq!(pending.next_chunk_index, 1);
    assert_eq!(pending.chunks[0].data.capacity(), 0);
    assert_eq!(pending.chunks[0].bytes, 4);
    assert_eq!(pending.chunks[1].data, "efgh");
    assert!(out.handle_v2_baseline_ack("terminal", "watch", 4));
    let pending = &out.pending_v2_baselines["terminal"];
    assert_eq!(pending.next_chunk_index, 2);
    assert_eq!(pending.chunks[1].data.capacity(), 0);
    assert_eq!(pending.chunks[2].data, "ijkl");
}

#[test]
fn baseline_chunks_split_where_the_width_or_the_process_changes() {
    let boundary = json!({"fromCursor": 7, "generation": "next"});
    let spans = SnapshotSpans::read(&json!({
        "columnChanges": [
            {"fromCursor": 0, "columns": 80},
            {"fromCursor": 4, "columns": null},
            {"fromCursor": 5, "columns": 40},
        ],
        "generationBoundaries": [boundary],
    }));
    let mut pending = PendingV2Baseline::default();
    // From cursor 2, with an emoji that takes two units.
    pending.split(2, "ab-\u{1f600}cd", 4096, &spans);
    let count = pending.chunks.len();
    let frames: Vec<Value> = pending
        .chunks
        .iter()
        .enumerate()
        .map(|(index, chunk)| {
            serde_json::from_str::<Value>(&pending.frame(index, count, chunk)).expect("frame")
                ["cursorSync"]
                .take()
        })
        .collect();
    let seen: Vec<_> = frames
        .iter()
        .map(|frame| {
            (
                frame["fromCursor"].as_u64().expect("from"),
                frame["toCursor"].as_u64().expect("to"),
                frame["data"].as_str().expect("data"),
                frame["terminalColumns"].as_u64(),
                frame.get("generationBoundaries").cloned(),
            )
        })
        .collect();
    assert_eq!(
        seen,
        [
            (2, 4, "ab", Some(80), None),
            (4, 5, "-", None, None),
            (5, 7, "\u{1f600}", Some(40), None),
            (7, 9, "cd", Some(40), Some(json!([boundary]))),
        ]
    );
    // Control characters count at their encoded size.
    let chunks = baseline_chunks(0, "\u{1b}\u{1b}a", 12, &SnapshotSpans::default());
    assert_eq!(chunks.len(), 2);
    assert_eq!(chunks[1].data, "a");
}

#[test]
fn restarts_do_not_shrink_a_baseline_chunk() {
    let boundary =
        |at: u64| json!({"fromCursor": at, "generation": format!("{at:036}"), "count": 256});
    let text = "x".repeat(4000);
    // Restarts before a resumed window, then one restart at every cursor of
    // the history that precedes a long run of text.
    for (from, restarts) in [(1000, 0..256), (0, 0..256)] {
        let spans = SnapshotSpans::read(&json!({
            "generationBoundaries": restarts.map(boundary).collect::<Vec<_>>(),
        }));
        let mut pending = PendingV2Baseline::default();
        pending.split(from, &text, 1024, &spans);
        let count = pending.chunks.len();
        for (index, chunk) in pending.chunks.iter().enumerate() {
            assert!(pending.frame(index, count, chunk).len() <= 1024);
        }
        let tail = pending
            .chunks
            .iter()
            .filter(|chunk| chunk.from_cursor >= 256)
            .count();
        assert!(tail <= 16, "{tail} chunks for the text after {from}");
    }
}

#[test]
fn output_that_arrives_while_a_terminal_attaches_follows_its_baseline() {
    let output = |generation: &str, from: u64, data: &str| {
        json!({"threadId":"t", "terminalInstanceId":generation, "fromCursor":from,
            "outputLength":from + data.len() as u64, "data":data})
    };
    for version in [1, 2] {
        let (mut client, mut out) = loopback_outbound();
        out.terminal_watches.insert(
            "t".to_owned(),
            TerminalWatchMode::Installing(LiveBuffer::default()),
        );
        out.sync_watched_threads();
        assert_eq!(lock_watched(&out.watched_threads).get("t"), Some(&false));
        for event in [
            output("old", 90, "late"),
            output("g", 0, "ab"),
            output("g", 2, "cd"),
            output("g", 4, "ef"),
        ] {
            out.deliveries.observe(&event);
            assert!(out.send_terminal_output_event(&event));
        }
        assert_eq!(out.flushed_bytes, 0);
        let sync = serde_json::from_value(json!({"version":version, "watchId":"w"})).expect("sync");
        let snapshot = json!({"generation":"g", "fromCursor":0, "toCursor":3, "data":"abc",
            "processState":"running", "terminalSize":{"cols":80,"rows":24}});
        assert!(out.install_terminal_watch("t", sync, &snapshot));
        assert_eq!(lock_watched(&out.watched_threads).get("t"), Some(&true));
        assert_eq!(out.pending_outbound_bytes(), 0);
        let mut received = vec![0; usize::try_from(out.flushed_bytes).expect("length")];
        client.read_exact(&mut received).expect("frames");
        let frames = String::from_utf8_lossy(&received).into_owned();
        // Nobody had seen this output, so its questions are answered once.
        assert_eq!(
            frames.matches("\"repliesFromCursor\":0").count(),
            1,
            "{frames}"
        );
        assert!(!frames.contains("late"), "{frames}");
        let baseline = frames.find("\"data\":\"abc\"").expect("baseline");
        let rest = frames
            .find("\"data\":\"d\"")
            .expect("rest of the split event");
        let live = frames.find("\"data\":\"ef\"").expect("live");
        assert!(baseline < rest && rest < live, "{frames}");
        assert_eq!(out.deliveries.replies_from("t", "g", 0, 6), None);
    }
}

#[test]
fn stalled_terminal_baseline_bounds_live_event_count_and_bytes() {
    for (data, accepted) in [("", 4096), ("é", 2)] {
        let (_client, mut out) = loopback_outbound();
        out.max_outbound_bytes = 4;
        out.pending_v2_baselines.insert(
            "terminal".to_owned(),
            PendingV2Baseline {
                terminal_id: "terminal".to_owned(),
                watch_id: "watch".to_owned(),
                process_state: "running".to_owned(),
                max_window_bytes: 4096,
                ..PendingV2Baseline::default()
            },
        );
        let event = json!({"threadId": "terminal", "data": data});
        for _ in 0..accepted {
            assert!(out.send_terminal_output_event(&event));
        }
        assert!(!out.send_terminal_output_event(&event));
        assert!(out.closed);
    }
}

#[test]
fn git_patches_preserve_sequence_without_sending_unrequested_files() {
    let (_client, mut out) = loopback_outbound();
    out.desktop_internal = false;
    let event = json!({"type":"remote-git-state","patch":{"revision":7,"treeChanged":{"projectId":"p"},"targets":{"k":{"ref":{"projectId":"p"},"status":{"unstaged":["private"]}}}}});
    let (filtered, _) = out
        .filter_outbound_event(&event)
        .expect("unsubscribed sequence frame");
    assert_eq!(filtered["patch"], json!({"revision":7,"targets":{}}));
    out.git_interests = Some(
        serde_json::from_value(json!([{"kind":"target","projectId":"p"}]))
            .expect("valid checkout interest"),
    );
    assert_eq!(
        out.filter_outbound_event(&event)
            .expect("subscribed frame")
            .0,
        event
    );
}

#[test]
fn settings_events_are_redacted_for_websocket_delivery() {
    let (_client, mut out) = loopback_outbound();
    for event_type in ["settings-changed", "settings-updated"] {
        let event = json!({
            "type": event_type,
            "settings": {"agentSettings": {"grok": {"sdkApiKey": "fake-secret"}},
                "themeMode": "dark", "mcpServers": [], "providerOrder": []}
        });
        let (paired, _) = out.filter_outbound_event(&event).expect("event");
        assert_eq!(
            paired["settings"],
            json!({"agentSettings": {"grok": {}}, "providerOrder": []})
        );
        out.desktop_internal = true;
        let (desktop, _) = out.filter_outbound_event(&event).expect("event");
        assert_eq!(
            desktop["settings"]["agentSettings"]["grok"]["sdkApiKey"],
            crate::app_controls::REDACTED_VALUE
        );
        assert_eq!(desktop["settings"]["themeMode"], "dark");
        out.desktop_internal = false;
    }
    let event = json!({"type":"settings-subject-changed", "subject":{"field":"sdkApiKey"}, "value":"fake-secret"});
    let (projected, _) = out.filter_outbound_event(&event).expect("event");
    assert!(projected.get("value").is_none());
    assert_eq!(projected["subject"], event["subject"]);

    // Schedule rows hold prompts and commands; every client gets only the id.
    for event in [
        json!({"type":"schedule-upserted", "schedule":{"id":"s1", "prompt":"private"}}),
        json!({"type":"schedule-deleted", "scheduleId":"s1"}),
        json!({"type":"schedule-run-updated", "scheduleId":"s1", "threadId":"private"}),
    ] {
        for desktop in [false, true] {
            out.desktop_internal = desktop;
            let (projected, _) = out.filter_outbound_event(&event).expect("event");
            assert_eq!(projected, json!({"type":event["type"], "scheduleId":"s1"}));
        }
    }
}

#[test]
fn notice_gate_rechecks_a_cached_clean_thread_after_acknowledgement() {
    let dir = tempfile::tempdir().expect("fixture");
    let path = dir.path().join("host.sqlite");
    let db = Arc::new(crate::db::EmbeddedDb::open(&path).expect("fixture"));
    let epoch = db.arm_runtime_persistence_epoch().expect("arm");
    let mut gate = NoticeGate::new(false, Some(Arc::clone(&db)));
    rusqlite::Connection::open(path).expect("fixture").execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            INSERT INTO thread_runtime_gaps(thread_id,episode_id,refused_events,refused_bytes,reason,epoch,created_at)
              VALUES('t','aaaabbbb-1111-4444-8888-111111111111',2,10,'age',1,70);
        ").expect("seed gap");
    assert!(!gate.gated("t"));
    let ack = db
        .execute_op(
            "acknowledge_runtime_gap",
            &json!({
                "threadId":"t","episodeId":"aaaabbbb-1111-4444-8888-111111111111",
                "currentEpoch":epoch,"reason":"age","refusedEvents":2,"refusedBytes":10,
                "extraEvents":0,"extraBytes":0,"now":77
            }),
        )
        .expect("acknowledge");
    assert!(!ack.is_null());
    assert!(gate.gated("t"));
    assert!(!gate.gated("other"));
    db.delete_thread("t", &crate::events::EventBus::new())
        .expect("delete");
    assert!(!gate.gated("t"));
    db.clean_shutdown();
}

#[test]
fn notice_gate_preserves_envelopes_for_legacy_clients() {
    let single =
        json!({"type":"thread-runtime-event","threadId":"t","event":{"type":"content.delta"}});
    let multi = json!({"type":"thread-runtime-events-multi","batches":[
        {"threadId":"t","events":[{"type":"content.delta"}]}
    ]});
    let mut legacy = NoticeGate::new(false, None);
    assert_eq!(
        legacy.filter(single.clone()),
        json!({"type":"thread-runtime-events","threadId":"t","events":[]})
    );
    assert_eq!(
        legacy.filter(multi.clone())["batches"][0]["events"],
        json!([])
    );
    assert_eq!(
        legacy.filter(json!({"type":"unrelated"})),
        json!({"type":"unrelated"})
    );
    let mut capable = NoticeGate::new(true, None);
    assert_eq!(capable.filter(single.clone()), single);
    assert_eq!(capable.filter(multi.clone()), multi);
}

#[cfg(windows)]
#[test]
fn windows_wake_waits_for_socket_or_notification() {
    use std::net::TcpListener;
    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("Windows readiness test");
    let mut client = TcpStream::connect(listener.local_addr().expect("Windows readiness test"))
        .expect("Windows readiness test");
    let (server, _) = listener.accept().expect("Windows readiness test");
    let wake = WsWake::new().expect("Windows readiness test");
    let sender = wake.sender();
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        wake.wait_ready(&server, false, -1);
        wake.drain();
        tx.send(()).expect("Windows readiness test");
        wake.wait_ready(&server, false, -1);
        tx.send(()).expect("Windows readiness test");
    });
    sender.notify();
    rx.recv_timeout(Duration::from_secs(5))
        .expect("Windows readiness test");
    client.write_all(b"x").expect("Windows readiness test");
    rx.recv_timeout(Duration::from_secs(5))
        .expect("Windows readiness test");
    worker.join().expect("Windows readiness test");
}

#[cfg(windows)]
#[test]
fn windows_wake_waits_until_the_idle_deadline() {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind");
    let _client = TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
    let (server, _) = listener.accept().expect("accept");
    let wake = WsWake::new().expect("wake");
    for _ in 0..8 {
        let start = Instant::now();
        assert!(!wake.wait_ready(&server, false, 16));
        assert!(start.elapsed() >= Duration::from_millis(16));
    }
}

#[cfg(windows)]
#[test]
fn windows_wake_reports_peer_disconnect() {
    use std::io::Read;
    use std::net::TcpListener;
    for shutdown in 0..4 {
        for _ in 0..20 {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
            let client =
                TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
            let (mut server, _) = listener.accept().expect("accept");
            server.set_nonblocking(true).expect("nonblocking");
            let wake = WsWake::new().expect("wake");
            let (started_tx, started_rx) = std::sync::mpsc::channel();
            let worker = std::thread::spawn(move || {
                started_tx.send(()).expect("started");
                assert!(
                    wake.wait_ready(&server, false, 3000),
                    "peer disconnect did not wake poll"
                );
                let mut byte = [0];
                let disconnected = match server.read(&mut byte) {
                    Ok(0) => true,
                    Err(error) => matches!(
                        error.kind(),
                        ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted
                    ),
                    _ => false,
                };
                assert!(disconnected, "read did not report disconnect");
            });
            started_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("worker started");
            let clone = client.try_clone_private().expect("clone");
            match shutdown {
                0 => {
                    drop(clone);
                    drop(client);
                }
                1 => {
                    client.shutdown(Shutdown::Both).expect("shutdown");
                    drop(clone);
                    drop(client);
                }
                2 => {
                    clone.shutdown(Shutdown::Both).expect("shutdown clone");
                    drop(client);
                    drop(clone);
                }
                _ => {
                    clone.shutdown(Shutdown::Both).expect("shutdown clone");
                    worker.join().expect("worker");
                    continue;
                }
            }
            worker.join().expect("worker");
        }
    }
}

#[test]
fn delivery_budget_rejects_overflow_and_releases_on_drop() {
    let queued = Arc::new(AtomicUsize::new(0));
    let message = BusMessage::Shared(1, Arc::new(json!({"type": "test"})));
    let bytes = delivery_message_bytes(&message, &OnceCell::new());
    assert!(reserve_delivery_bytes(&queued, bytes, bytes));
    assert!(!reserve_delivery_bytes(&queued, 1, bytes));
    assert!(reserve_delivery_bytes(
        &WS_DELIVERY_BYTES,
        bytes,
        usize::MAX
    ));
    let delivery = DeliveryMessage {
        message: Some(message),
        bytes,
        queued: Arc::clone(&queued),
    };
    drop(delivery);
    assert_eq!(queued.load(Ordering::Acquire), 0);
}

struct TestPair {
    client: TcpStream,
    // A protocol error can leave unread bytes on the server. On Windows,
    // closing the last handle then resets the connection before the client
    // can read the Close frame. Keep it alive through the frame assertion.
    _server_guard: TcpStream,
    handle: Option<std::thread::JoinHandle<()>>,
    active: Arc<AtomicU64>,
    shutdown: Arc<AtomicBool>,
    bus: Arc<EventBus>,
    revocations: WsRevocationRegistry,
    read_buf: Vec<u8>,
    read_pos: usize,
}

const TEST_SESSION_ID: &str = "test-session";

fn masked_frame(fin: bool, opcode: u8, payload: &[u8], mask: bool) -> Vec<u8> {
    masked_frame_bytes((if fin { 0x80 } else { 0x00 }) | opcode, payload, mask)
}

/// One masked frame with an explicitly chosen first byte (RSV/opcode).
fn masked_frame_bytes(first_byte: u8, payload: &[u8], mask: bool) -> Vec<u8> {
    let mask_key = [0x01u8, 0x02, 0x03, 0x04];
    let mut frame = vec![first_byte];
    let mask_bit: u8 = if mask { 0x80 } else { 0x00 };
    #[allow(clippy::cast_possible_truncation)]
    if payload.len() < 126 {
        frame.push(mask_bit | payload.len() as u8);
    } else if payload.len() <= u16::MAX as usize {
        #[allow(clippy::cast_possible_truncation)]
        let len16 = payload.len() as u16;
        frame.push(mask_bit | 126);
        frame.extend_from_slice(&len16.to_be_bytes());
    } else {
        frame.push(mask_bit | 127);
        #[allow(clippy::cast_possible_truncation)]
        frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    if mask {
        frame.extend_from_slice(&mask_key);
    }
    for (index, byte) in payload.iter().enumerate() {
        frame.push(if mask {
            byte ^ mask_key[index % 4]
        } else {
            *byte
        });
    }
    frame
}

fn spawn_pair() -> TestPair {
    spawn_pair_with(Arc::new(EventBus::new()), None, None)
}

fn spawn_pair_with(
    bus: Arc<EventBus>,
    after_seq: Option<u64>,
    declared_epoch: Option<String>,
) -> TestPair {
    spawn_pair_options(
        bus,
        after_seq,
        declared_epoch,
        WsConnectionOptions {
            scopes: crate::auth::OPERATOR_SCOPES
                .iter()
                .map(|s| s.to_string())
                .collect(),
            ..Default::default()
        },
    )
}

mod paired;

fn spawn_pair_options(
    bus: Arc<EventBus>,
    after_seq: Option<u64>,
    declared_epoch: Option<String>,
    options: WsConnectionOptions,
) -> TestPair {
    let subscribers = bus.subscriber_count();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let addr = listener.local_addr().expect("local addr");
    let client = TcpStream::connect(addr).expect("connect pair");
    let (server, _) = listener.accept().expect("accept pair");
    let _ = client.set_nonblocking(false);
    let _ = client.set_read_timeout(Some(std::time::Duration::from_secs(10)));
    let shutdown = Arc::new(AtomicBool::new(false));
    let shutdown_thread = Arc::clone(&shutdown);
    let active = Arc::new(AtomicU64::new(0));
    let active_thread = Arc::clone(&active);
    let _ = server.set_nodelay(true);
    let server_guard = server
        .try_clone_private()
        .expect("retain test server socket");
    let bus_thread = Arc::clone(&bus);
    let revocations: WsRevocationRegistry = Arc::new(Mutex::new(HashMap::new()));
    let revocations_thread = Arc::clone(&revocations);
    let handle = std::thread::spawn(move || {
        let reservation = WsReservation::try_acquire(&active_thread, crate::http::MAX_WS_HANDLERS)
            .expect("reserve ws slot");
        let revocation = WsRevocation::register(&revocations_thread, TEST_SESSION_ID.to_owned());
        serve_connection_v3(
            server,
            Vec::new(),
            "dGhlIHNhbXBsZSBub25jZQ==",
            reservation,
            &shutdown_thread,
            &bus_thread,
            ReplayCursor {
                after_seq,
                declared_epoch,
                last_desktop_seq: None,
            },
            revocation,
            options,
        );
    });
    let mut pair = TestPair {
        client,
        _server_guard: server_guard,
        handle: Some(handle),
        active,
        shutdown,
        bus,
        revocations,
        read_buf: Vec::new(),
        read_pos: 0,
    };
    // Drain the 101 handshake head, then the ready frame.
    {
        let mut head: Vec<u8> = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            pair.client.read_exact(&mut byte).expect("handshake read");
            head.push(byte[0]);
            if head.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        assert!(
            head.starts_with(b"HTTP/1.1 101"),
            "unexpected handshake: {}",
            String::from_utf8_lossy(&head)
        );
    }
    // Desktop clients can publish immediately in the socket open callback.
    assert_eq!(
        pair.bus.subscriber_count(),
        subscribers + 1,
        "101 before subscription"
    );
    let _ = pair.read_server_frame();
    pair
}

impl TestPair {
    fn send(&mut self, bytes: &[u8]) {
        self.client.write_all(bytes).expect("client write");
        let _ = self.client.flush();
    }

    fn read_exact(&mut self, out: &mut [u8]) {
        let mut filled = 0usize;
        while filled < out.len() {
            if self.read_pos < self.read_buf.len() {
                let take = (self.read_buf.len() - self.read_pos).min(out.len() - filled);
                out[filled..filled + take]
                    .copy_from_slice(&self.read_buf[self.read_pos..self.read_pos + take]);
                self.read_pos += take;
                filled += take;
            } else {
                self.read_buf.clear();
                self.read_pos = 0;
                let mut buf = [0u8; 8192];
                let count = self.client.read(&mut buf).expect("client read");
                assert!(count > 0, "server closed unexpectedly");
                self.read_buf.extend_from_slice(&buf[..count]);
            }
        }
    }

    fn read_server_frame(&mut self) -> (u8, Vec<u8>) {
        let mut head = [0u8; 2];
        self.read_exact(&mut head);
        let opcode = head[0] & 0x0f;
        let mut len = u64::from(head[1] & 0x7f);
        if len == 126 {
            let mut ext = [0u8; 2];
            self.read_exact(&mut ext);
            len = u64::from(u16::from_be_bytes(ext));
        } else if len == 127 {
            let mut ext = [0u8; 8];
            self.read_exact(&mut ext);
            len = u64::from_be_bytes(ext);
        }
        let mut payload = vec![0u8; len as usize];
        if len > 0 {
            self.read_exact(&mut payload);
        }
        (opcode, payload)
    }

    fn expect_close(&mut self, code: u16) {
        let (opcode, payload) = self.read_server_frame();
        assert_eq!(opcode, OP_CLOSE);
        assert_eq!(payload.len(), 2);
        assert_eq!(u16::from_be_bytes([payload[0], payload[1]]), code);
    }

    fn join(&mut self) {
        if let Some(handle) = self.handle.take() {
            handle.join().expect("server thread panicked");
        }
        assert_eq!(self.active.load(Ordering::SeqCst), 0);
    }
}

#[test]
fn accept_matches_rfc6455_example() {
    // RFC 6455 §1.3 worked example.
    assert_eq!(
        compute_accept("dGhlIHNhbXBsZSBub25jZQ=="),
        "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
    );
}

#[test]
fn fragmented_message_under_cap_is_reassembled() {
    let mut pair = spawn_pair();
    pair.send(&masked_frame(false, OP_TEXT, br#"{"type":"pi"#, true));
    pair.send(&masked_frame(true, OP_CONTINUATION, br#"ng"}"#, true));
    let (opcode, payload) = pair.read_server_frame();
    assert_eq!(opcode, OP_TEXT);
    let pong: serde_json::Value = serde_json::from_slice(&payload).expect("pong JSON");
    assert_eq!(pong["type"], json!("pong"));
    assert!(pong["receivedAt"].is_u64(), "{pong}");
    pair.send(&masked_frame(true, OP_CLOSE, b"", true));
    let _ = pair.read_server_frame();
    pair.join();
}

#[test]
fn text_ping_pong_carries_received_at_and_echoes_correlation_fields() {
    let mut pair = spawn_pair();
    pair.send(&masked_frame(
        true,
        OP_TEXT,
        br#"{"type":"ping","id":"app-1","sentAt":7}"#,
        true,
    ));
    let (opcode, payload) = pair.read_server_frame();
    assert_eq!(opcode, OP_TEXT);
    let pong: serde_json::Value = serde_json::from_slice(&payload).expect("pong JSON");
    assert_eq!(pong["type"], json!("pong"));
    assert_eq!(pong["id"], json!("app-1"));
    assert_eq!(pong["sentAt"], json!(7));
    assert!(
        pong["receivedAt"].as_u64().is_some_and(|ms| ms > 0),
        "{pong}"
    );
    // A bare ping gets only the contract fields.
    pair.send(&masked_frame(true, OP_TEXT, br#"{"type":"ping"}"#, true));
    let (opcode, payload) = pair.read_server_frame();
    assert_eq!(opcode, OP_TEXT);
    let pong: serde_json::Value = serde_json::from_slice(&payload).expect("pong JSON");
    assert_eq!(pong["type"], json!("pong"));
    assert!(pong["receivedAt"].is_u64(), "{pong}");
    assert!(pong.get("id").is_none(), "{pong}");
    assert!(pong.get("sentAt").is_none(), "{pong}");
    pair.send(&masked_frame(true, OP_CLOSE, b"", true));
    let _ = pair.read_server_frame();
    pair.join();
}

#[test]
fn fragmented_message_over_cap_closes_1009() {
    let mut pair = spawn_pair();
    let chunk = vec![b'a'; MAX_MESSAGE_BYTES / 2 + 1];
    pair.send(&masked_frame(false, OP_BINARY, &chunk, true));
    pair.send(&masked_frame(true, OP_CONTINUATION, &chunk, true));
    pair.expect_close(CLOSE_MESSAGE_TOO_BIG);
    pair.join();
}

#[test]
fn unmasked_client_frame_closes_1002() {
    let mut pair = spawn_pair();
    pair.send(&masked_frame(true, OP_TEXT, br#"{"type":"ping"}"#, false));
    pair.expect_close(CLOSE_PROTOCOL_ERROR);
    pair.join();
}

#[test]
fn fragmented_control_frame_closes_1002() {
    let mut pair = spawn_pair();
    pair.send(&masked_frame(false, OP_PING, b"hi", true));
    pair.expect_close(CLOSE_PROTOCOL_ERROR);
    pair.join();
}

#[test]
fn oversized_control_frame_closes_1002() {
    let mut pair = spawn_pair();
    pair.send(&masked_frame(true, OP_PING, &[b'x'; 126], true));
    pair.expect_close(CLOSE_PROTOCOL_ERROR);
    pair.join();
}

#[test]
fn new_data_frame_during_fragment_closes_1002() {
    let mut pair = spawn_pair();
    pair.send(&masked_frame(false, OP_TEXT, br#"{"type":"pi"#, true));
    pair.send(&masked_frame(true, OP_TEXT, br#"ng"}"#, true));
    pair.expect_close(CLOSE_PROTOCOL_ERROR);
    pair.join();
}

#[test]
fn continuation_without_fragment_closes_1002() {
    let mut pair = spawn_pair();
    pair.send(&masked_frame(true, OP_CONTINUATION, b"orphan", true));
    pair.expect_close(CLOSE_PROTOCOL_ERROR);
    pair.join();
}

#[test]
fn invalid_utf8_text_closes_1007() {
    let mut pair = spawn_pair();
    pair.send(&masked_frame(true, OP_TEXT, &[0xff, 0xfe], true));
    pair.expect_close(CLOSE_INVALID_PAYLOAD);
    pair.join();
}

#[test]
fn rsv_bits_close_1002() {
    for rsv in [0x40u8, 0x20, 0x10] {
        let mut pair = spawn_pair();
        pair.send(&masked_frame_bytes(
            0x80 | rsv | OP_TEXT,
            br#"{"type":"ping"}"#,
            true,
        ));
        pair.expect_close(CLOSE_PROTOCOL_ERROR);
        pair.join();
    }
}

#[test]
fn unknown_opcodes_close_1002() {
    for opcode in [0x03u8, 0x07, 0x0B, 0x0F] {
        let mut pair = spawn_pair();
        pair.send(&masked_frame_bytes(0x80 | opcode, b"", true));
        pair.expect_close(CLOSE_PROTOCOL_ERROR);
        pair.join();
    }
}

#[test]
fn drain_wait_wakes_when_last_reservation_drops() {
    let active = Arc::new(AtomicU64::new(0));
    let reservation = WsReservation::try_acquire(&active, 1).expect("reserve slot");
    let waiting = active.clone();
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        wait_for_ws_drain(&waiting, Duration::from_secs(5));
        done_tx.send(()).expect("signal drain");
    });
    assert_eq!(
        done_rx.recv_timeout(Duration::from_millis(50)),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
    );
    drop(reservation);
    done_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("drain wakes before its deadline");
    worker.join().expect("drain worker");
    assert_eq!(active.load(Ordering::SeqCst), 0);
}

#[test]
fn reservation_guard_is_exclusive_and_released_on_drop() {
    let active = Arc::new(AtomicU64::new(0));
    let reservation = WsReservation::try_acquire(&active, 1).expect("first reservation");
    assert_eq!(active.load(Ordering::SeqCst), 1);
    assert!(
        WsReservation::try_acquire(&active, 1).is_none(),
        "capacity must be exclusive"
    );
    drop(reservation);
    assert_eq!(active.load(Ordering::SeqCst), 0);
}

#[cfg(unix)]
#[test]
fn handshake_write_failure_releases_the_reservation() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let addr = listener.local_addr().expect("local addr");
    let client = TcpStream::connect(addr).expect("connect pair");
    let (server, _) = listener.accept().expect("accept pair");
    // A shut-down write side makes the 101 handshake write fail.
    server
        .shutdown(std::net::Shutdown::Write)
        .expect("shutdown write");
    let active = Arc::new(AtomicU64::new(0));
    let reservation =
        WsReservation::try_acquire(&active, crate::http::MAX_WS_HANDLERS).expect("reserve slot");
    assert_eq!(active.load(Ordering::SeqCst), 1);
    let shutdown = AtomicBool::new(false);
    let revocations: WsRevocationRegistry = Arc::new(Mutex::new(HashMap::new()));
    let bus = Arc::new(EventBus::new());
    serve_connection(
        server,
        Vec::new(),
        "dGhlIHNhbXBsZSBub25jZQ==",
        reservation,
        &shutdown,
        &bus,
        ReplayCursor::default(),
        WsRevocation::register(&revocations, TEST_SESSION_ID.to_owned()),
    );
    assert_eq!(active.load(Ordering::SeqCst), 0);
    assert_eq!(bus.subscriber_count(), 0);
    drop(client);
}

#[test]
fn delivery_stops_while_publisher_retains_sink() {
    let mut pair = spawn_pair();
    let retained_sink = pair.bus.retain_v3_sink_for_test().expect("live sink");
    pair.bus.publish(json!({"type": "remote-threads-changed"}));
    let (opcode, payload) = pair.read_server_frame();
    assert_eq!(opcode, OP_TEXT);
    assert!(String::from_utf8_lossy(&payload).contains("remote-threads-changed"));
    pair.client.shutdown(Shutdown::Both).expect("close client");
    let handle = pair.handle.take().expect("server thread");
    let (finished_tx, finished_rx) = std::sync::mpsc::channel();
    let joiner = std::thread::spawn(move || {
        let _ = finished_tx.send(handle.join());
    });
    let result = finished_rx.recv_timeout(Duration::from_secs(5));
    drop(retained_sink);
    result
        .expect("handler stopped with sink retained")
        .expect("server thread");
    joiner.join().expect("joiner");
    assert_eq!(pair.active.load(Ordering::SeqCst), 0);
}

#[test]
fn shutdown_sends_close_1001_and_exits() {
    let mut pair = spawn_pair();
    pair.shutdown.store(true, Ordering::SeqCst);
    pair.expect_close(CLOSE_GOING_AWAY);
    pair.join();
}

fn heartbeat_options(live: Option<Arc<AtomicBool>>) -> WsConnectionOptions {
    WsConnectionOptions {
        scopes: ["session:read".to_owned()].into(),
        heartbeat_interval: Some(Duration::from_millis(200)),
        session_live: live.map(|live| {
            Arc::new(move || live.load(Ordering::SeqCst)) as Arc<dyn Fn() -> bool + Send + Sync>
        }),
        ..Default::default()
    }
}

#[test]
fn a_silent_peer_is_dropped_and_an_answering_peer_is_kept() {
    let mut pair = spawn_pair_options(
        Arc::new(EventBus::new()),
        None,
        None,
        heartbeat_options(None),
    );
    for _ in 0..3 {
        assert_eq!(pair.read_server_frame().0, OP_PING);
        pair.send(&masked_frame(true, OP_PONG, b"", true));
    }
    // No more answers: one last ping, then the connection ends.
    assert_eq!(pair.read_server_frame().0, OP_PING);
    pair.join();
    assert_eq!(pair.active.load(Ordering::SeqCst), 0);
}

#[test]
fn a_heartbeat_waits_for_a_client_that_is_still_draining_a_backlog() {
    let mut heartbeat = Heartbeat::new(Duration::from_secs(30));
    assert!(heartbeat.peer_is_alive(0));
    heartbeat.pinged(100, 50);
    assert!(heartbeat.peer_is_alive(120), "draining towards the ping");
    assert!(!heartbeat.peer_is_alive(100), "stalled before the ping");
    // The ping left at once, so later events do not prove anything.
    heartbeat.pinged(150, 0);
    assert!(!heartbeat.peer_is_alive(9_000));
    heartbeat.heard = true;
    assert!(heartbeat.peer_is_alive(150));
}

#[test]
fn an_expired_session_is_closed_without_waiting_for_a_message() {
    let live = Arc::new(AtomicBool::new(true));
    let mut pair = spawn_pair_options(
        Arc::new(EventBus::new()),
        None,
        None,
        heartbeat_options(Some(Arc::clone(&live))),
    );
    live.store(false, Ordering::SeqCst);
    pair.expect_close(CLOSE_POLICY_VIOLATION);
    pair.join();
}

#[test]
fn an_expired_session_cannot_act_between_heartbeats() {
    let live = Arc::new(AtomicBool::new(true));
    let mut options = heartbeat_options(Some(Arc::clone(&live)));
    options.heartbeat_interval = None;
    let mut pair = spawn_pair_options(Arc::new(EventBus::new()), None, None, options);
    live.store(false, Ordering::SeqCst);
    pair.send(&masked_frame(
        true,
        OP_TEXT,
        br#"{"type":"ping","id":"late"}"#,
        true,
    ));
    pair.expect_close(CLOSE_POLICY_VIOLATION);
    pair.join();
}

#[test]
fn session_revocation_closes_1008_without_delivering_queued_events() {
    let mut pair = spawn_pair();
    assert_eq!(revoke_ws_session(&pair.revocations, TEST_SESSION_ID), 1);
    // A broadcast published after the revocation is queued on the bus
    // channel but must never reach this socket.
    pair.bus
        .publish(json!({ "type": "auth-session-revoked", "sessionId": "s1" }));
    pair.expect_close(CLOSE_POLICY_VIOLATION);
    pair.join();
    // The latch deregistered with the connection.
    assert_eq!(revoke_ws_session(&pair.revocations, TEST_SESSION_ID), 0);
}

#[test]
fn live_bus_events_are_broadcast_to_connected_clients() {
    let mut pair = spawn_pair();
    pair.bus
        .publish(json!({ "type": "remote-threads-changed", "version": 3 }));
    let (opcode, payload) = pair.read_server_frame();
    assert_eq!(opcode, OP_TEXT);
    let frame: serde_json::Value = serde_json::from_slice(&payload).expect("event frame");
    assert_eq!(frame["type"], json!("event"));
    assert_eq!(frame["seq"], json!(1));
    assert_eq!(frame["event"]["type"], json!("remote-threads-changed"));
    assert_eq!(frame["event"]["version"], json!(3));
    pair.send(&masked_frame(true, OP_CLOSE, b"", true));
    let _ = pair.read_server_frame();
    pair.join();
}

#[test]
fn reconnect_replays_missed_events_after_ready() {
    let bus = Arc::new(EventBus::new());
    bus.expect_clients();
    bus.publish(json!({ "type":"thread-state","n": 1 }));
    bus.publish(json!({ "type":"thread-state","n": 2 }));
    bus.publish(json!({ "type":"thread-state","n": 3 }));
    let epoch = bus.remote_epoch();
    let mut pair = spawn_pair_with(bus, Some(1), Some(epoch.clone()));
    // spawn_pair drained the ready frame; replay frames follow in order.
    for expected_seq in [2u64, 3] {
        let (opcode, payload) = pair.read_server_frame();
        assert_eq!(opcode, OP_TEXT);
        let frame: serde_json::Value = serde_json::from_slice(&payload).expect("replay frame");
        assert_eq!(frame["type"], json!("event"));
        assert_eq!(frame["seq"].as_u64(), Some(expected_seq));
        assert_eq!(frame["event"]["n"].as_u64(), Some(expected_seq));
    }
    pair.send(&masked_frame(true, OP_CLOSE, b"", true));
    let _ = pair.read_server_frame();
    pair.join();
}

#[test]
fn reconnect_with_stale_epoch_gets_resync_required() {
    let bus = Arc::new(EventBus::new());
    bus.publish(json!({ "type":"thread-state","n": 1 }));
    let mut pair = spawn_pair_with(bus, Some(0), Some("stale-epoch".to_owned()));
    let (opcode, payload) = pair.read_server_frame();
    assert_eq!(opcode, OP_TEXT);
    let frame: serde_json::Value = serde_json::from_slice(&payload).expect("resync frame");
    assert_eq!(frame["type"], json!("resync-required"));
    assert_eq!(frame["reason"], json!("epoch_mismatch"));
    assert_eq!(frame["seq"], json!(1));
    assert!(
        frame["epoch"]
            .as_str()
            .is_some_and(|epoch| !epoch.is_empty())
    );
    pair.send(&masked_frame(true, OP_CLOSE, b"", true));
    let _ = pair.read_server_frame();
    pair.join();
}

#[test]
fn git_interest_streams_checkout_changes_without_client_polling() {
    let dir = tempfile::tempdir().expect("temporary host directory");
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo).expect("create repository");
    assert!(
        std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(&repo)
            .status()
            .expect("run git init")
            .success()
    );
    let db = Arc::new(
        crate::db::EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open host database"),
    );
    let bus = Arc::new(EventBus::new());
    db.upsert_project(&json!({
        "id":"repo","name":"Project","location":{"kind":if cfg!(windows) {"windows"} else {"posix"},"path":repo},
        "createdAt":"2026-01-01T00:00:00.000Z"
    }),0,&bus).expect("register checkout");
    let service = Arc::new(
        crate::native_supervisor::git_workspace::GitWorkspaceService::new(
            dir.path().into(),
            bus.clone(),
            |_| Ok(()),
        ),
    );
    service.enable_live_git(db);
    let mut pair = spawn_pair_with(bus, None, None);
    pair.send(&masked_frame(
        true,
        OP_TEXT,
        br#"{"type":"git-state-interests","interests":[{"kind":"target","projectId":"repo"}]}"#,
        true,
    ));
    let read = |pair: &mut TestPair| {
        let (opcode, bytes) = pair.read_server_frame();
        assert_eq!(opcode, OP_TEXT);
        let frame: Value = serde_json::from_slice(&bytes).expect("decode WebSocket frame");
        assert_eq!(frame["event"]["type"], "remote-git-state");
        let patch = &frame["event"]["patch"];
        let target = patch["targets"]
            .as_object()
            .expect("target map")
            .values()
            .next()
            .expect("initial or changed checkout");
        assert_eq!(target["ref"]["projectId"], "repo");
        target["status"]["unstaged"].clone()
    };
    assert_eq!(read(&mut pair), json!([]));
    std::fs::write(repo.join("hello.txt"), "hello").expect("edit fixture");
    assert_eq!(read(&mut pair)[0]["path"], "hello.txt");
    pair.send(&masked_frame(true, OP_CLOSE, b"", true));
    let _ = pair.read_server_frame();
    pair.join();
    service.clean_shutdown();
}

#[test]
fn interest_frames_are_recorded_without_closing_the_socket() {
    let mut pair = spawn_pair();
    pair.send(&masked_frame(
        true,
        OP_TEXT,
        br#"{"type":"thread-item-interests","threadIds":["t1","t2"]}"#,
        true,
    ));
    pair.send(&masked_frame(
        true,
        OP_TEXT,
        br#"{"type":"git-state-interests","interests":[{"threadId":"t1"}]}"#,
        true,
    ));
    // The socket stays live: a ping still earns its pong.
    pair.send(&masked_frame(true, OP_TEXT, br#"{"type":"ping"}"#, true));
    let (opcode, payload) = pair.read_server_frame();
    assert_eq!(opcode, OP_TEXT);
    let pong: serde_json::Value = serde_json::from_slice(&payload).expect("pong JSON");
    assert_eq!(pong["type"], json!("pong"));
    pair.send(&masked_frame(true, OP_CLOSE, b"", true));
    let _ = pair.read_server_frame();
    pair.join();
}

#[test]
fn cursor_sync_v2_chunks_respect_window_and_respond_to_ping_mid_baseline() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    let client = TcpStream::connect(addr).expect("connect");
    let (server, _) = listener.accept().expect("accept");
    let _ = client.set_nonblocking(false);
    let _ = client.set_read_timeout(Some(Duration::from_secs(5)));
    let server_guard = server.try_clone_private().expect("guard");

    let dir = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(crate::db::EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let bus = Arc::new(EventBus::new());
    let scrollback =
        Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(Arc::clone(&db)));
    let sessions = Arc::new(poracode_supervisor::SupervisorSessionRegistry::new());
    let supervisor = Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
        dir.path().to_path_buf(),
        Arc::clone(&db),
        Arc::clone(&bus),
        Arc::clone(&scrollback),
        sessions,
    ));
    db.execute_op(
        "upsert_project",
        &json!({
            "project": {
                "id": "p-v2",
                "name": "P",
                "location": { "kind": "posix", "path": "/tmp/p-v2" },
                "createdAt": "2026-01-01T00:00:00.000Z"
            },
            "sortOrder": 0
        }),
    )
    .expect("project");
    db.execute_op(
        "upsert_thread",
        &json!({
            "thread": {
                "id": "sh-v2",
                "projectId": "p-v2",
                "title": "Shell",
                "agentKind": "claude",
                "config": {},
                "status": "idle",
                "attention": "none",
                "presentationMode": "terminal",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z"
            },
            "sortOrder": 0
        }),
    )
    .expect("thread");
    // Seed terminal scrollback > 2 * 1024 bytes directly via scrollback persistence
    // so `readTerminalSnapshot` returns a multi-chunk payload for `sh-v2`.
    let payload_str = "A".repeat(3_500);
    scrollback.enqueue_output("sh-v2", payload_str.clone(), 3_500, "gen-1", Some(80), None);
    let _ = scrollback.flush_thread("sh-v2");

    let shutdown = Arc::new(AtomicBool::new(false));
    let shutdown_t = Arc::clone(&shutdown);
    let bus_t = Arc::clone(&bus);
    let active = Arc::new(AtomicU64::new(0));
    let active_t = Arc::clone(&active);
    let revocations: WsRevocationRegistry = Arc::new(Mutex::new(HashMap::new()));
    let revocations_t = Arc::clone(&revocations);
    let default_scopes: HashSet<String> = crate::auth::OPERATOR_SCOPES
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    let handle = std::thread::spawn(move || {
        let res = WsReservation::try_acquire(&active_t, 16).expect("res");
        let rev = WsRevocation::register(&revocations_t, TEST_SESSION_ID.to_owned());
        serve_connection_v3(
            server,
            Vec::new(),
            "dGhlIHNhbXBsZSBub25jZQ==",
            res,
            &shutdown_t,
            &bus_t,
            ReplayCursor::default(),
            rev,
            WsConnectionOptions {
                scopes: default_scopes,
                native_supervisor: Some(supervisor),
                ..Default::default()
            },
        );
    });

    let mut pair = TestPair {
        client,
        _server_guard: server_guard,
        handle: Some(handle),
        active,
        shutdown,
        bus,
        revocations,
        read_buf: Vec::new(),
        read_pos: 0,
    };
    let mut head = Vec::new();
    let mut b = [0u8; 1];
    loop {
        pair.client.read_exact(&mut b).expect("hs");
        head.push(b[0]);
        if head.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let _ready = pair.read_server_frame();

    let watch = json!({
        "type": "terminal-watch",
        "id": "sh-v2",
        "cursorSync": {
            "version": 2,
            "watchId": "w-v2",
            "maxChunkBytes": 1024,
            "maxWindowBytes": 1024,
        }
    })
    .to_string();
    pair.send(&masked_frame(true, OP_TEXT, watch.as_bytes(), true));

    // First chunk arrives immediately; next chunk waits for ACK while ping gets pong.
    let (op0, p0) = pair.read_server_frame();
    assert_eq!(op0, OP_TEXT);
    let c0: Value = serde_json::from_slice(&p0).expect("chunk 0");
    assert_eq!(c0["type"], json!("terminal-watch-baseline-chunk"));
    assert_eq!(c0["cursorSync"]["chunkIndex"], json!(0));
    // The budget covers the whole encoded frame.
    let chunk_count = c0["cursorSync"]["chunkCount"].as_u64().expect("count");
    assert!(chunk_count > 3 && p0.len() <= 1024, "{chunk_count}");
    assert!(c0["cursorSync"].get("isFinal").is_none());

    pair.send(&masked_frame(
        true,
        OP_TEXT,
        br#"{"type":"ping","id":"mid"}"#,
        true,
    ));
    let (op_pong, p_pong) = pair.read_server_frame();
    assert_eq!(op_pong, OP_TEXT);
    let pong: Value = serde_json::from_slice(&p_pong).expect("pong");
    assert_eq!(pong["type"], json!("pong"));
    assert_eq!(pong["id"], json!("mid"));

    let mut prev_to = c0["cursorSync"]["toCursor"].as_u64().expect("toCursor");
    let mut assembled = c0["cursorSync"]["data"].as_str().expect("data0").to_owned();
    for expected_idx in 1..chunk_count {
        let ack = json!({
            "type": "terminal-watch-baseline-ack",
            "id": "sh-v2",
            "cursorSync": {
                "version": 2,
                "watchId": "w-v2",
                "throughCursor": prev_to,
            }
        })
        .to_string();
        pair.send(&masked_frame(true, OP_TEXT, ack.as_bytes(), true));
        let (op, p) = pair.read_server_frame();
        assert_eq!(op, OP_TEXT);
        assert!(p.len() <= 1024, "{}", p.len());
        let chunk: Value = serde_json::from_slice(&p).expect("chunk");
        assert_eq!(chunk["cursorSync"]["chunkIndex"], json!(expected_idx));
        assert_eq!(chunk["cursorSync"]["fromCursor"], json!(prev_to));
        prev_to = chunk["cursorSync"]["toCursor"].as_u64().expect("toCursor");
        assembled.push_str(chunk["cursorSync"]["data"].as_str().expect("data"));
    }
    assert_eq!(prev_to, 3500);
    assert_eq!(assembled, payload_str);

    pair.send(&masked_frame(true, OP_CLOSE, b"", true));
    let _ = pair.read_server_frame();
    pair.join();
}

#[test]
fn slow_receiver_exceeding_outbound_budget_is_evicted_promptly() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    let client = TcpStream::connect(addr).expect("connect");
    let (server, _) = listener.accept().expect("accept");
    let _ = server.set_nodelay(true);

    let bus = Arc::new(EventBus::new());
    let bus_t = Arc::clone(&bus);
    let shutdown = Arc::new(AtomicBool::new(false));
    let shutdown_t = Arc::clone(&shutdown);
    let active = Arc::new(AtomicU64::new(0));
    let active_t = Arc::clone(&active);
    let revocations: WsRevocationRegistry = Arc::new(Mutex::new(HashMap::new()));
    let revocations_t = Arc::clone(&revocations);
    let default_scopes: HashSet<String> = crate::auth::OPERATOR_SCOPES
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    let handle = std::thread::spawn(move || {
        let res = WsReservation::try_acquire(&active_t, 16).expect("res");
        let rev = WsRevocation::register(&revocations_t, TEST_SESSION_ID.to_owned());
        serve_connection_v3(
            server,
            Vec::new(),
            "dGhlIHNhbXBsZSBub25jZQ==",
            res,
            &shutdown_t,
            &bus_t,
            ReplayCursor::default(),
            rev,
            WsConnectionOptions {
                scopes: default_scopes,
                // Tight cap smaller than OS socket buffer forces queued eviction.
                max_outbound_bytes: Some(8 * 1024),
                ..Default::default()
            },
        );
    });

    // Publish while the server thread starts and fills past both the OS
    // socket buffer and the 8 KiB outbound cap, then verify prompt eviction.
    let big = "Z".repeat(256 * 1024);
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    for i in 0..512 {
        if handle.is_finished() {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "slow receiver was not evicted within 10s"
        );
        bus.publish(json!({ "type": "remote-threads-changed", "idx": i, "pad": big }));
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(
        handle.is_finished(),
        "server should exit promptly once outbound budget is exceeded"
    );
    handle.join().expect("server exits cleanly on eviction");
    drop(client);
}

#[test]
fn permessage_deflate_negotiates_compresses_outbound_and_inflates_inbound() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    let mut client = TcpStream::connect(addr).expect("connect");
    let (server, _) = listener.accept().expect("accept");
    let _ = client.set_nonblocking(false);
    let _ = client.set_read_timeout(Some(Duration::from_secs(5)));

    let bus = Arc::new(EventBus::new());
    let bus_t = Arc::clone(&bus);
    let shutdown = Arc::new(AtomicBool::new(false));
    let shutdown_t = Arc::clone(&shutdown);
    let active = Arc::new(AtomicU64::new(0));
    let active_t = Arc::clone(&active);
    let revocations: WsRevocationRegistry = Arc::new(Mutex::new(HashMap::new()));
    let revocations_t = Arc::clone(&revocations);
    let default_scopes: HashSet<String> = crate::auth::OPERATOR_SCOPES
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    let handle = std::thread::spawn(move || {
        let res = WsReservation::try_acquire(&active_t, 16).expect("res");
        let rev = WsRevocation::register(&revocations_t, TEST_SESSION_ID.to_owned());
        serve_connection_v3(
            server,
            Vec::new(),
            "dGhlIHNhbXBsZSBub25jZQ==",
            res,
            &shutdown_t,
            &bus_t,
            ReplayCursor::default(),
            rev,
            WsConnectionOptions {
                scopes: default_scopes,
                permessage_deflate_header: Some(
                    "permessage-deflate; server_no_context_takeover; client_no_context_takeover"
                        .to_owned(),
                ),
                ..Default::default()
            },
        );
    });

    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        client.read_exact(&mut byte).expect("handshake");
        head.push(byte[0]);
        if head.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let head_str = String::from_utf8_lossy(&head);
    assert!(head_str.contains("Sec-WebSocket-Extensions: permessage-deflate"));

    // Helper to read raw frame + RSV1 flag.
    let read_raw = |stream: &mut TcpStream| -> (u8, bool, Vec<u8>) {
        let mut hdr = [0u8; 2];
        stream.read_exact(&mut hdr).expect("hdr");
        let compressed = hdr[0] & RSV1_BIT != 0;
        let opcode = hdr[0] & 0x0f;
        let mut len = u64::from(hdr[1] & 0x7f);
        if len == 126 {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext).expect("len16");
            len = u64::from(u16::from_be_bytes(ext));
        } else if len == 127 {
            let mut ext = [0u8; 8];
            stream.read_exact(&mut ext).expect("len64");
            len = u64::from_be_bytes(ext);
        }
        let mut payload = vec![0u8; len as usize];
        if !payload.is_empty() {
            stream.read_exact(&mut payload).expect("payload");
        }
        (opcode, compressed, payload)
    };

    // Drain initial `ready`.
    let (op_ready, comp_ready, p_ready) = read_raw(&mut client);
    assert_eq!(op_ready, OP_TEXT);
    assert!(!comp_ready);
    let ready_json: Value = serde_json::from_slice(&p_ready).expect("ready");
    assert_eq!(ready_json["type"], json!("ready"));

    // Large repetitive outbound event must arrive compressed with RSV1.
    let repeated = "repetitive-content-".repeat(40);
    bus.publish(json!({ "type": "remote-threads-changed", "note": repeated }));
    let (op_ev, comp_ev, p_ev) = read_raw(&mut client);
    assert_eq!(op_ev, OP_TEXT);
    assert!(comp_ev, "outbound compressible frame must set RSV1");
    let inflated_ev = inflate_message(p_ev, MAX_MESSAGE_BYTES).expect("inflate");
    let ev_json: Value = serde_json::from_slice(&inflated_ev).expect("ev json");
    assert_eq!(ev_json["event"]["note"], json!(repeated));

    // Send compressed client ping with RSV1 set; server inflates and replies pong.
    let ping_bytes = br#"{"type":"ping","id":"comp-ping"}"#;
    let comp_ping = deflate_message(ping_bytes).expect("deflate ping");
    let mut frame = Vec::with_capacity(comp_ping.len() + 6);
    frame.push(0x80 | RSV1_BIT | OP_TEXT);
    frame.push(0x80 | u8::try_from(comp_ping.len()).expect("len"));
    let mask_key = [1u8, 2, 3, 4];
    frame.extend_from_slice(&mask_key);
    for (idx, b) in comp_ping.iter().enumerate() {
        frame.push(b ^ mask_key[idx % 4]);
    }
    client.write_all(&frame).expect("send comp ping");

    let (op_pong, comp_pong, p_pong) = read_raw(&mut client);
    assert_eq!(op_pong, OP_TEXT);
    let raw_pong = if comp_pong {
        inflate_message(p_pong, MAX_MESSAGE_BYTES).expect("inflate pong")
    } else {
        p_pong
    };
    let pong_json: Value = serde_json::from_slice(&raw_pong).expect("pong");
    assert_eq!(pong_json["type"], json!("pong"));
    assert_eq!(pong_json["id"], json!("comp-ping"));

    client
        .write_all(&masked_frame(true, OP_CLOSE, b"", true))
        .expect("close");
    let _ = read_raw(&mut client);
    handle.join().expect("clean join");
}

#[test]
fn coalesce_terminal_deliveries_moves_payload_and_retains_reservations() {
    let payload = json!({"threadId": "t", "data": "x".repeat(32_000)});
    let data_ptr = payload["data"].as_str().expect("data").as_ptr();
    let queued = Arc::new(AtomicUsize::new(0));
    let message = BusMessage::TerminalOutput(Arc::new(payload));
    let bytes = delivery_message_bytes(&message, &OnceCell::new());
    assert!(reserve_delivery_bytes(&queued, bytes, usize::MAX));
    assert!(reserve_delivery_bytes(
        &WS_DELIVERY_BYTES,
        bytes,
        usize::MAX
    ));
    let mut deliveries = vec![DeliveryMessage {
        message: Some(message),
        bytes,
        queued: Arc::clone(&queued),
    }];
    let merged = coalesce_terminal_deliveries(&mut deliveries);
    assert!(
        matches!(merged.as_slice(), [BusMessage::TerminalOutput(value)]
        if value["data"].as_str().expect("data").as_ptr() == data_ptr)
    );
    assert_eq!(queued.load(Ordering::Acquire), bytes);
    drop(deliveries);
    assert_eq!(queued.load(Ordering::Acquire), 0);
}

#[test]
fn coalesce_bus_batch_merges_contiguous_terminal_output_and_prioritizes_control() {
    let mk_out = |tid: &str, gen_id: &str, from: u64, to: u64, data: &str, cols: u64| {
        BusMessage::TerminalOutput(Arc::new(json!({
            "type": "thread-output",
            "threadId": tid,
            "terminalInstanceId": gen_id,
            "fromCursor": from,
            "outputLength": to,
            "terminalColumns": cols,
            "data": data,
        })))
    };
    let batch = vec![
        mk_out("t1", "g1", 0, 5, "hello", 80),
        mk_out("t2", "g2", 0, 3, "foo", 80),
        BusMessage::Shared(10, Arc::new(json!({ "type": "runtime.truncated" }))),
        mk_out("t1", "g1", 5, 11, " world", 80),
        // Gap -> must not merge.
        mk_out("t1", "g1", 12, 14, "!!", 80),
        // Generation change -> must not merge.
        mk_out("t2", "g2b", 3, 6, "bar", 80),
        // Oversize -> must not exceed MAX_COALESCED_OUTPUT_DATA_BYTES.
        mk_out("t3", "g3", 0, 40_000, &"a".repeat(40_000), 80),
        mk_out("t3", "g3", 40_000, 80_000, &"b".repeat(40_000), 80),
    ];

    let coalesced = coalesce_bus_batch(batch);
    assert_eq!(coalesced.len(), 7);
    assert!(matches!(coalesced[0], BusMessage::Shared(10, _)));

    let extract = |idx: usize| -> &Value {
        match &coalesced[idx] {
            BusMessage::TerminalOutput(v) => Some(v.as_ref()),
            _ => None,
        }
        .expect("expected TerminalOutput")
    };
    let t1_first = extract(1);
    assert_eq!(t1_first["threadId"], "t1");
    assert_eq!(t1_first["fromCursor"], 0);
    assert_eq!(t1_first["outputLength"], 11);
    assert_eq!(t1_first["data"], "hello world");

    let t2_first = extract(2);
    assert_eq!(t2_first["data"], "foo");

    let t1_gap = extract(3);
    assert_eq!(t1_gap["fromCursor"], 12);
    assert_eq!(t1_gap["data"], "!!");

    let t2_gen = extract(4);
    assert_eq!(t2_gen["terminalInstanceId"], "g2b");

    let t3_a = extract(5);
    let t3_b = extract(6);
    assert_eq!(t3_a["data"].as_str().expect("t3_a data").len(), 40_000);
    assert_eq!(t3_b["data"].as_str().expect("t3_b data").len(), 40_000);
}

#[test]
fn outbound_buffer_reclaims_capacity_after_large_burst() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    let mut client = TcpStream::connect(addr).expect("connect");
    let (server, _) = listener.accept().expect("accept");
    let drain = std::thread::spawn(move || {
        let mut buf = [0u8; 65_536];
        while let Ok(n) = client.read(&mut buf) {
            if n == 0 {
                break;
            }
        }
    });
    let mut out = WsOutbound {
        vision: Default::default(),
        stream: server.into(),
        outbound: vec![b'x'; MAX_RETAINED_OUTBOUND_CAPACITY + 32_768],
        outbound_pos: 0,
        flushed_bytes: 0,
        max_outbound_bytes: MAX_RETAINED_OUTBOUND_CAPACITY * 4,
        permessage_deflate: false,
        closed: false,
        closed_flag: Arc::new(AtomicBool::new(false)),
        revoked: Arc::new(AtomicBool::new(false)),
        wake: None,
        deflate_encoder: None,
        desktop_internal: false,
        local_admin: false,
        notice_gate: NoticeGate::new(true, None),
        catalog_changes_bounded: false,
        events_sent_seq: 0,
        desktop_sent_seq: 0,
        pending_shared: BTreeMap::new(),
        pending_desktop: BTreeMap::new(),
        thread_interests: None,
        git_interests: None,
        terminal_watches: HashMap::new(),
        pending_v2_baselines: HashMap::new(),
        watched_threads: Default::default(),
        deliveries: Default::default(),
    };
    assert!(out.outbound.capacity() > MAX_RETAINED_OUTBOUND_CAPACITY);
    assert!(out.flush_outbound());
    assert_eq!(out.outbound.len(), 0);
    assert_eq!(out.outbound.capacity(), 0);
    let queued = Arc::new(AtomicUsize::new(0));
    let send = |out: &mut WsOutbound, seq| {
        let message = BusMessage::Shared(
            seq,
            Arc::new(json!({"type":"thread-state","threadId":"t","status":"working"})),
        );
        let bytes = delivery_message_bytes(&message, &OnceCell::new());
        assert!(reserve_delivery_bytes(&queued, bytes, usize::MAX));
        assert!(reserve_delivery_bytes(
            &WS_DELIVERY_BYTES,
            bytes,
            usize::MAX
        ));
        assert!(out.deliver(DeliveryMessage {
            message: Some(message),
            bytes,
            queued: Arc::clone(&queued)
        }));
    };
    send(&mut out, 2);
    assert!(queued.load(Ordering::Acquire) > 0);
    send(&mut out, 1);
    assert_eq!(queued.load(Ordering::Acquire), 0);
    drop(out);
    let _ = drain.join();
}

#[test]
fn shutdown_wakers_unblock_idle_connection_immediately() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    let mut client = TcpStream::connect(addr).expect("connect");
    let (server, _) = listener.accept().expect("accept");
    let _ = client.set_nonblocking(false);
    let _ = client.set_read_timeout(Some(Duration::from_secs(5)));

    let bus = Arc::new(EventBus::new());
    let bus_t = Arc::clone(&bus);
    let shutdown = Arc::new(AtomicBool::new(false));
    let shutdown_t = Arc::clone(&shutdown);
    let active = Arc::new(AtomicU64::new(0));
    let active_t = Arc::clone(&active);
    let revocations: WsRevocationRegistry = Arc::new(Mutex::new(HashMap::new()));
    let revocations_t = Arc::clone(&revocations);
    let wakers: WsShutdownWakers = Arc::new(Mutex::new(Vec::new()));
    let wakers_t = Arc::clone(&wakers);
    let handle = std::thread::spawn(move || {
        let res = WsReservation::try_acquire(&active_t, 16).expect("res");
        let rev = WsRevocation::register(&revocations_t, TEST_SESSION_ID.to_owned());
        serve_connection_v3(
            server,
            Vec::new(),
            "dGhlIHNhbXBsZSBub25jZQ==",
            res,
            &shutdown_t,
            &bus_t,
            ReplayCursor::default(),
            rev,
            WsConnectionOptions {
                shutdown_wakers: Some(wakers_t),
                ..Default::default()
            },
        );
    });

    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        client.read_exact(&mut byte).expect("handshake");
        head.push(byte[0]);
        if head.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    // Drain initial `ready` frame.
    let mut hdr = [0u8; 2];
    client.read_exact(&mut hdr).expect("ready hdr");
    let mut len = u64::from(hdr[1] & 0x7f);
    if len == 126 {
        let mut ext = [0u8; 2];
        client.read_exact(&mut ext).expect("ready len16");
        len = u64::from(u16::from_be_bytes(ext));
    }
    let mut payload = vec![0u8; len as usize];
    client.read_exact(&mut payload).expect("ready payload");

    let started = Instant::now();
    shutdown.store(true, Ordering::SeqCst);
    wake_all_ws(&wakers);
    let mut close_hdr = [0u8; 2];
    client.read_exact(&mut close_hdr).expect("close hdr");
    assert_eq!(close_hdr[0] & 0x0f, OP_CLOSE);
    handle.join().expect("join");
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(wakers.lock().expect("lock").is_empty());
}

#[test]
fn read_only_scope_ignores_terminal_input_without_bypassing_validation() {
    let bus = Arc::new(EventBus::new());
    let dir = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(crate::db::EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let scrollback =
        Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(Arc::clone(&db)));
    let sessions = Arc::new(poracode_supervisor::SupervisorSessionRegistry::new());
    let supervisor = Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
        dir.path().to_path_buf(),
        db,
        Arc::clone(&bus),
        scrollback,
        sessions,
    ));
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    let mut client = TcpStream::connect(addr).expect("connect");
    let _ = client.set_read_timeout(Some(Duration::from_secs(2)));
    let (server, _) = listener.accept().expect("accept");
    let mut scopes = HashSet::new();
    scopes.insert("session:read".to_owned());
    let options = WsConnectionOptions {
        scopes,
        native_supervisor: Some(supervisor),
        ..Default::default()
    };
    let outbound = Arc::new(Mutex::new(WsOutbound {
        vision: Default::default(),
        stream: server.into(),
        outbound: Vec::new(),
        outbound_pos: 0,
        flushed_bytes: 0,
        max_outbound_bytes: MAX_RETAINED_OUTBOUND_CAPACITY * 4,
        permessage_deflate: false,
        closed: false,
        closed_flag: Arc::new(AtomicBool::new(false)),
        revoked: Arc::new(AtomicBool::new(false)),
        wake: None,
        deflate_encoder: None,
        desktop_internal: false,
        local_admin: false,
        notice_gate: NoticeGate::new(true, None),
        catalog_changes_bounded: false,
        events_sent_seq: 0,
        desktop_sent_seq: 0,
        pending_shared: BTreeMap::new(),
        pending_desktop: BTreeMap::new(),
        thread_interests: None,
        git_interests: None,
        terminal_watches: HashMap::new(),
        pending_v2_baselines: HashMap::new(),
        watched_threads: Default::default(),
        deliveries: Default::default(),
    }));
    // `session:read` lacks `terminal:operate` / `session:operate`, so
    // `terminal-input` must be rejected by validation and must not touch
    // the supervisor or crash, and legacy unvalidated `set-interests`
    // cannot populate interests. A valid ping still succeeds.
    assert!(handle_text(
        &outbound,
        br#"{"type":"terminal-input","id":"t1","data":"rm -rf /\r"}"#,
        &bus,
        "conn-1",
        &options,
    ));
    assert!(outbound.lock().expect("lock").outbound.is_empty());
    assert!(handle_text(
        &outbound,
        br#"{"type":"set-interests","threadItemInterests":["t1"]}"#,
        &bus,
        "conn-1",
        &options,
    ));
    assert!(outbound.lock().expect("lock").thread_interests.is_none());
    assert!(handle_text(
        &outbound,
        br#"{"type":"ping","id":"p1"}"#,
        &bus,
        "conn-1",
        &options,
    ));
    let mut frame = [0u8; 256];
    let n = client.read(&mut frame).expect("pong bytes");
    let text = String::from_utf8_lossy(&frame[2..n]);
    assert!(
        text.contains("\"type\":\"pong\""),
        "unexpected frame: {text}"
    );
}

#[test]
fn an_undeliverable_event_asks_the_client_to_resync() {
    let (mut client, mut out) = loopback_outbound();
    let marker = json!({"type": crate::events::OVERSIZED_EVENT});
    assert!(out.enqueue_bus_event(5, &marker));
    let mut head = [0_u8; 2];
    client.read_exact(&mut head).expect("frame head");
    let mut payload = vec![0; usize::from(head[1])];
    client.read_exact(&mut payload).expect("frame payload");
    let frame: Value = serde_json::from_slice(&payload).expect("frame json");
    assert_eq!(frame["type"], "resync-required");
    assert_eq!(frame["seq"], 5);
}

/// A server replaying 6 MiB to a client that may hold only 64 KiB queued.
fn oversized_replay(stall: Duration) -> (TcpStream, Arc<AtomicBool>, std::thread::JoinHandle<()>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let client = TcpStream::connect(listener.local_addr().expect("addr")).expect("connect");
    let (server, _) = listener.accept().expect("accept");
    let _ = client.set_read_timeout(Some(Duration::from_secs(10)));

    let bus = Arc::new(EventBus::new());
    bus.expect_clients();
    let pad = "Z".repeat(32 * 1024);
    for i in 0..200 {
        bus.publish(json!({ "type": "remote-threads-changed", "idx": i, "pad": pad }));
    }
    let bus_t = Arc::clone(&bus);
    let shutdown = Arc::new(AtomicBool::new(false));
    let shutdown_t = Arc::clone(&shutdown);
    let active_t = Arc::new(AtomicU64::new(0));
    let revocations: WsRevocationRegistry = Arc::new(Mutex::new(HashMap::new()));
    let cursor = ReplayCursor {
        after_seq: Some(0),
        declared_epoch: Some(bus.remote_epoch()),
        ..Default::default()
    };
    let handle = std::thread::spawn(move || {
        let res = WsReservation::try_acquire(&active_t, 16).expect("res");
        let rev = WsRevocation::register(&revocations, TEST_SESSION_ID.to_owned());
        serve_connection_v3(
            server,
            Vec::new(),
            "dGhlIHNhbXBsZSBub25jZQ==",
            res,
            &shutdown_t,
            &bus_t,
            cursor,
            rev,
            WsConnectionOptions {
                max_outbound_bytes: Some(64 * 1024),
                heartbeat_interval: Some(stall),
                ..Default::default()
            },
        );
    });
    (client, shutdown, handle)
}

#[test]
fn a_replay_larger_than_the_outbound_budget_waits_for_the_client() {
    let (mut client, shutdown, handle) = oversized_replay(Duration::from_secs(30));
    // Let the socket buffers fill before reading.
    std::thread::sleep(Duration::from_millis(200));

    let mut head = Vec::new();
    let mut byte = [0_u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        client.read_exact(&mut byte).expect("handshake");
        head.push(byte[0]);
    }
    let mut frame = || {
        let mut head = [0_u8; 2];
        client.read_exact(&mut head).expect("frame head");
        let len = match head[1] {
            126 => {
                let mut len = [0; 2];
                client.read_exact(&mut len).expect("length");
                usize::from(u16::from_be_bytes(len))
            }
            len => usize::from(len),
        };
        let mut payload = vec![0; len];
        client.read_exact(&mut payload).expect("payload");
        serde_json::from_slice::<Value>(&payload).expect("frame json")
    };
    assert_eq!(frame()["type"], "ready");
    for seq in 1..=200 {
        let next = frame();
        assert_eq!(
            (&next["type"], &next["seq"]),
            (&json!("event"), &json!(seq)),
            "{:.300}",
            next.to_string()
        );
    }
    shutdown.store(true, Ordering::SeqCst);
    drop(client);
    handle.join().expect("server exits");
}

#[test]
fn a_client_that_stops_reading_a_replay_is_dropped() {
    let (client, _shutdown, handle) = oversized_replay(Duration::from_millis(300));
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while !handle.is_finished() {
        assert!(std::time::Instant::now() < deadline, "stalled replay kept");
        std::thread::sleep(Duration::from_millis(10));
    }
    handle.join().expect("server exits");
    drop(client);
}
