use super::*;

fn operator_scopes() -> HashSet<String> {
    [
        "session:read",
        "session:operate",
        "terminal:read",
        "terminal:operate",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect()
}

fn viewer_scopes() -> HashSet<String> {
    ["session:read", "terminal:read"]
        .into_iter()
        .map(str::to_owned)
        .collect()
}

#[test]
fn remotely_consumed_allowlist_blocks_internal_events() {
    assert_eq!(REMOTELY_CONSUMED_EVENT_TYPES.len(), 19);
    for allowed in REMOTELY_CONSUMED_EVENT_TYPES {
        assert!(is_remotely_consumed_event(&json!({ "type": allowed })));
        assert!(!is_desktop_internal_event_type(allowed));
    }
    for internal in DESKTOP_INTERNAL_EVENT_TYPES {
        assert!(
            !is_remotely_consumed_event(&json!({ "type": internal })),
            "internal event {internal} must never pass REMOTELY_CONSUMED_EVENT_TYPES"
        );
    }

    let mut window = ReplayWindow::with_defaults("epoch-1");
    assert!(window.push(json!({ "type": "agent-detected" })).is_none());
    assert!(window.push(json!({ "type": "lsp-message" })).is_none());
    assert!(window.push(json!({ "type": "git-changed" })).is_none());
    assert_eq!(window.head_seq(), 0);
    assert_eq!(
        window.push(json!({ "type": "thread-state", "threadId": "t1" })),
        Some(1)
    );
    assert_eq!(window.head_seq(), 1);
}

#[test]
fn client_scope_filters_bulk_runtime_content_and_keeps_requests_and_seq_contiguous() {
    let mut scope = ClientScope::new("c1", "s1", viewer_scopes());
    scope
        .update_item_interests(vec!["t-watched".to_owned()])
        .expect("set item interests");

    // Bulk item delta on unwatched thread collapses to empty plural envelope.
    let unwatched_delta = json!({
        "type": "thread-runtime-event",
        "threadId": "t-other",
        "event": { "type": "content.delta", "delta": "secret payload" },
    });
    let scoped = scope.scope_event(&unwatched_delta).expect("allowed type");
    assert_eq!(scoped.omitted_runtime_thread_ids, vec!["t-other"]);
    assert_eq!(
        scoped.event,
        json!({
            "type": "thread-runtime-events",
            "threadId": "t-other",
            "events": [],
        })
    );

    // Approval / request.opened on unwatched thread MUST pass through!
    let approval_batch = json!({
        "type": "thread-runtime-events",
        "threadId": "t-other",
        "events": [
            { "type": "item.updated", "payload": { "text": "bulk" } },
            { "type": "request.opened", "requestId": "req-1" },
        ],
    });
    let scoped_batch = scope.scope_event(&approval_batch).expect("allowed");
    assert_eq!(scoped_batch.omitted_runtime_thread_ids, vec!["t-other"]);
    assert_eq!(
        scoped_batch.event["events"],
        json!([{ "type": "request.opened", "requestId": "req-1" }])
    );

    // Watched thread passes untouched.
    let watched_batch = json!({
        "type": "thread-runtime-events",
        "threadId": "t-watched",
        "events": [{ "type": "item.updated", "payload": { "text": "visible" } }],
    });
    let scoped_watched = scope.scope_event(&watched_batch).expect("allowed");
    assert!(scoped_watched.omitted_runtime_thread_ids.is_empty());
    assert_eq!(scoped_watched.event, watched_batch);
}

#[test]
fn client_scope_git_interests_strips_heavy_pr_bundles_unless_requested() {
    let mut scope = ClientScope::new("c1", "s1", viewer_scopes());
    scope
        .update_git_interests(vec![GitStateInterest::PullRequest {
            project_id: "proj-1".to_owned(),
            pr_number: 42,
            branch: None,
            include_review_bundle: Some(true),
        }])
        .expect("git interests");
    assert!(scope.git_project_ids().contains("proj-1"));

    let wanted = ["pr", "2:h1", "6:proj-1", "2:42"].join("\0");
    let other = ["pr", "2:h1", "6:proj-2", "2:99"].join("\0");
    let git_event = json!({
        "type": "remote-git-state",
        "patch": {
            "revision": 2,
            "pullRequests": {
                (wanted.clone()): { "freshness": {}, "diff": "keep-me", "files": [1] },
                (other.clone()): { "freshness": {}, "diff": "strip-me", "files": [2], "reviewThreads": [3] }
            }
        }
    });
    let scoped = scope.scope_event(&git_event).expect("allowed");
    let prs = &scoped.event["patch"]["pullRequests"];
    assert_eq!(prs[&wanted]["diff"], json!("keep-me"));
    let stripped = &prs[&other];
    assert!(stripped.get("diff").is_none());
    assert!(stripped.get("files").is_none());
    assert!(stripped.get("reviewThreads").is_none());
    assert!(stripped.get("freshness").is_some());
}

#[test]
fn replay_window_emits_resync_required_only_on_lag_gap_or_epoch_mismatch() {
    let mut window = ReplayWindow::new("epoch-1", 4, 1024 * 1024);
    let scope = ClientScope::new("c1", "s1", viewer_scopes());

    for i in 1..=6 {
        window.push(json!({ "type": "thread-state", "threadId": format!("t{i}") }));
    }
    // Retained window holds seq 3..=6; oldest_seq = 3.
    assert_eq!(window.head_seq(), 6);
    assert_eq!(window.oldest_seq(), 3);

    // Caught up: zero frames, NO resync-required.
    assert_eq!(
        window.plan_replay(Some(6), Some("epoch-1"), &scope),
        ReplayOutcome::Replay(vec![])
    );

    // Within retained window (after_seq = 2 -> replays 3..=6): NO resync-required.
    match window.plan_replay(Some(2), Some("epoch-1"), &scope) {
        ReplayOutcome::Replay(frames) => {
            let seqs: Vec<u64> = frames.iter().filter_map(|f| f["seq"].as_u64()).collect();
            assert_eq!(seqs, vec![3, 4, 5, 6]);
        }
        other => panic!("expected replay, got {other:?}"),
    }

    // Lagged past ring capacity (after_seq = 1): emits resync-required(seq_evicted).
    assert_eq!(
        window.plan_replay(Some(1), Some("epoch-1"), &scope),
        ReplayOutcome::ResyncRequired {
            seq: 6,
            epoch: "epoch-1".to_owned(),
            reason: ResyncReason::SeqEvicted,
        }
    );

    // Generation/epoch mismatch: emits resync-required(epoch_mismatch).
    assert_eq!(
        window.plan_replay(Some(5), Some("old-epoch"), &scope),
        ReplayOutcome::ResyncRequired {
            seq: 6,
            epoch: "epoch-1".to_owned(),
            reason: ResyncReason::EpochMismatch,
        }
    );

    // Oversized event gap: emits resync-required(missed_event).
    window.record_undeliverable_gap(); // seq 7 missing from ring
    window.push(json!({ "type": "thread-state", "threadId": "t8" })); // seq 8
    assert_eq!(
        window.plan_replay(Some(6), Some("epoch-1"), &scope),
        ReplayOutcome::ResyncRequired {
            seq: 8,
            epoch: "epoch-1".to_owned(),
            reason: ResyncReason::MissedEvent,
        }
    );
}

#[test]
fn outbound_byte_budget_enforces_per_principal_and_global_limits() {
    let mut budget = OutboundByteBudget::new(OutboundBudgetLimits {
        max_queued_bytes_per_principal: 1000,
        max_total_queued_bytes: 1500,
    });

    let r1 = budget
        .try_reserve("conn-a1", "p-a", 600)
        .expect("reserve 600 on conn-a1");
    assert!(r1.evicted_connections.is_empty());
    let r2 = budget
        .try_reserve("conn-a2", "p-a", 300)
        .expect("reserve 300 on conn-a2");
    assert_eq!(budget.queued_bytes_for_principal("p-a"), 900);

    // Crossing 1000 evicts most congested socket (conn-a1), but bytes stay held
    // until socket closes/writes settle!
    let refused = budget
        .try_reserve("conn-a2", "p-a", 200)
        .expect_err("evicted bytes still retained");
    assert!(matches!(
        refused,
        BudgetRefusal::PrincipalBudgetExhausted { ref evicted_connections }
        if evicted_connections == &vec!["conn-a1".to_owned()]
    ));
    assert!(budget.is_evicting("conn-a1"));

    // Once conn-a1 finishes/closes, its bytes are freed and new frames succeed.
    budget.release_connection("conn-a1");
    assert_eq!(budget.queued_bytes_for_principal("p-a"), 300);
    let r3 = budget
        .try_reserve("conn-a2", "p-a", 200)
        .expect("succeeds after release");
    assert!(budget.release_reservation("conn-a2", r2.ticket_id));
    assert!(budget.release_reservation("conn-a2", r3.ticket_id));
    assert_eq!(budget.total_queued_bytes(), 0);
}

#[test]
fn terminal_cursor_sync_and_inbound_validation_helpers() {
    // Terminal watch + cursor resync
    let mut reg = TerminalCursorSync::new();
    let mut scope = ClientScope::new("c1", "s1", viewer_scopes());
    let watch = scope
        .watch_terminal(
            "t1",
            Some(TerminalCursorSyncRequest {
                version: TERMINAL_CURSOR_SYNC_V2_VERSION,
                watch_id: "w1".to_owned(),
                max_chunk_bytes: Some(4096),
                max_window_bytes: Some(8192),
                resume: Some(TerminalResumeCursor {
                    generation: "gen-1".to_owned(),
                    cursor: 50,
                }),
            }),
            Some(&mut reg),
        )
        .expect("install v2 watch")
        .expect("reliable watch");
    assert!(scope.watches_terminal("t1"));
    assert!(reg.is_current("c1", "t1", "w1", watch.epoch));

    // Same generation resumes at cursor 50; generation change falls back to from_cursor 10.
    assert_eq!(
        resolve_terminal_baseline_resume(
            Some(&TerminalResumeCursor {
                generation: "gen-1".to_owned(),
                cursor: 50
            }),
            Some("gen-1"),
            10,
            100
        ),
        (true, 50)
    );
    assert_eq!(
        resolve_terminal_baseline_resume(
            Some(&TerminalResumeCursor {
                generation: "gen-1".to_owned(),
                cursor: 50
            }),
            Some("gen-2"),
            10,
            100
        ),
        (false, 10)
    );

    // Surrogate-pair-safe baseline slicing
    let slices = slice_terminal_baseline_chunks("😀😀abc", 0, 12, 4); // data_budget = 8 bytes
    assert!(slices.len() >= 2);
    let reassembled: String = slices.iter().map(|s| s.data.as_str()).collect();
    assert_eq!(reassembled, "😀😀abc");
    assert_eq!(slices.last().unwrap().to_cursor, 7);

    // Inbound validation: terminal-input requires operate scope & <= 65536 UTF-16 units
    let input_payload = br#"{"type":"terminal-input","id":"t1","data":"ls\r"}"#;
    let denied = validate_inbound_ws_message(input_payload, &viewer_scopes())
        .expect_err("viewer must not send terminal-input");
    assert_eq!(denied.code(), "scope_denied");

    let session_only = HashSet::from(["session:read".into(), "session:operate".into()]);
    let denied = validate_inbound_ws_message(input_payload, &session_only)
        .expect_err("session:operate alone must not type into terminals");
    assert_eq!(denied.code(), "scope_denied");

    let ok = validate_inbound_ws_message(input_payload, &operator_scopes())
        .expect("operator may send terminal-input");
    assert!(matches!(ok, InboundWsMessage::TerminalInput { .. }));

    let too_big = json!({
        "type": "terminal-input",
        "id": "t1",
        "data": "x".repeat(MAX_TERMINAL_WS_INPUT_CHARS + 1),
    })
    .to_string();
    let err_big = validate_inbound_ws_message(too_big.as_bytes(), &operator_scopes())
        .expect_err("oversized terminal input must fail");
    assert_eq!(err_big.code(), "payload_limit_exceeded");

    // Interest-update validation: max 200 threadIds
    let too_many_threads = json!({
        "type": "thread-item-interests",
        "threadIds": (0..=MAX_THREAD_ITEM_INTERESTS).map(|i| format!("t{i}")).collect::<Vec<_>>(),
    })
    .to_string();
    let err_threads = validate_inbound_ws_message(too_many_threads.as_bytes(), &viewer_scopes())
        .expect_err("must enforce 200 threadId limit");
    assert_eq!(err_threads.code(), "payload_limit_exceeded");
}
