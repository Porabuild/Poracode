#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;
use crate::auth::{AuthStore, OPERATOR_SCOPES};
use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::http_v3::tests::{mint_token, test_ctx};
use crate::http_v3::{REMOTE_COMMAND_ID_HEADER, REMOTE_PROTOCOL_VERSION_HEADER, dispatch_v3_api};

#[test]
fn bounded_snapshot_trims_and_preserves_cursors_under_exact_caps() {
    let controls = |newest: &str| {
        json!({
            "thread": {"id": "t"},
            "runtimeItems": [{"id": "old", "text": "x".repeat(4096)}, {"id": "new", "text": newest}],
            "completedTurns": [],
            "runtimeNextCursor": null,
            "completedTurnsNextCursor": null
        }).as_object().unwrap().clone()
    };
    let data = json!({
        "keptMeta": [{"itemId": "new", "position": 2, "kind": "item"},
            {"itemId": "old", "position": 1, "kind": "item"}],
        "turnsMeta": [], "itemsOmitted": false, "turnsOmitted": false
    });
    let caps = json!({"maxWireBytes": 1024, "maxDecodeBytes": 2048});
    let response = bounded_history_snapshot(controls("é🙂"), &data, false, &caps);
    assert_eq!(response.status, 200);
    let body = std::str::from_utf8(&response.body).unwrap();
    assert!(history_fits(body, &caps));
    let page: Value = serde_json::from_str(body).unwrap();
    assert_eq!(page["runtimeItems"], json!([{"id": "new", "text": "é🙂"}]));
    assert_eq!(page["runtimeNextCursor"], 2);

    assert_eq!(
        bounded_history_snapshot(controls(&"🙂".repeat(1024)), &data, false, &caps).status,
        422
    );
    assert_eq!(
        bounded_history_snapshot(
            controls("new"),
            &data,
            false,
            &json!({"maxWireBytes": 2, "maxDecodeBytes": 4})
        )
        .status,
        503
    );
}

#[test]
fn history_caps_cursor_detail_and_thread_commands_conform_to_remote_v3() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();

    let (pairing, _, _) = auth
        .mint_pairing_with_options(
            crate::auth::PairingOptions {
                scopes: OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect(),
                label: None,
                ttl_ms: crate::auth::PAIRING_TTL_MS,
                ephemeral: false,
                session_ttl_ms: None,
            },
            false,
        )
        .expect("mint");
    let token = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange")["accessToken"]
        .as_str()
        .expect("token")
        .to_owned();

    db.upsert_project(
        &json!({
            "id": "p1",
            "name": "Repo",
            "location": { "kind": "posix", "path": "/tmp/repo" },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("project");
    for (tid, order) in [("t1", 0), ("t2", 1)] {
        db.upsert_thread(
            &json!({
                "id": tid,
                "projectId": "p1",
                "title": tid,
                "agentKind": "claude",
                "config": { "model": "sonnet" },
                "status": "idle",
                "attention": "none",
                "canResumeWithConfig": false,
                "archived": false,
                "done": false,
                "starred": false,
                "presentationMode": "gui",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            order,
            &events,
        )
        .expect("thread");
    }
    db.apply_thread_runtime_events(
        "t1",
        &[
            json!({
                "type": "item.started",
                "threadId": "t1",
                "itemId": "cmd-item-1",
                "itemType": "command_execution",
                "payload": { "command": "echo hi", "metadata": { "exitCode": null } }
            }),
            json!({
                "type": "content.delta",
                "threadId": "t1",
                "itemId": "cmd-item-1",
                "stream": "stdout",
                "delta": "hi\n"
            }),
            json!({
                "type": "item.completed",
                "threadId": "t1",
                "itemId": "cmd-item-1"
            }),
            json!({
                "type": "item.started", "threadId": "t1",
                "itemId": "file-1", "itemType": "file_change",
                "payload": {
                    "path": "src/lib.rs",
                    "diffSummary": { "added": 1, "removed": 0 },
                    "diff": "x".repeat(8192)
                }
            }),
            json!({
                "type": "item.completed", "threadId": "t1", "itemId": "file-1"
            }),
        ],
        &events,
    )
    .expect("runtime item");

    let ctx = V3DispatchContext {
        owner_generation: "gen-1",
        desktop_id: "desk-1",
        host_label: "Host",
        host_mode: "desktop",
        app_version: "1.0.0",
        http_base_url: "http://127.0.0.1:8080",
        ws_base_url: "ws://127.0.0.1:8080/ws",
        direct_loopback_peer: true,
        forwards: None,
        environments: None,
        db: Some(&db),
        auth: Some(&auth),
        events: &events,
        native_supervisor: None,
        supervisor_bridge: None,
        supervisor_sessions: None,
        provider_dispatcher: None,
        settings: None,
        base_dir: None,
        durable: None,
        uploads: None,
        local_images: None,
        image_store: None,
        uptime_ms: 0,
        requests_total: 0,
        ws_active: 0,
        helpers: None,
        service_support: None,
        native_requests: None,
        host_capabilities: None,
        computer_use: None,
    };

    let headers = vec![
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];

    // Every read shows a thread that is being removed as archived.
    let shows_archived = |path: &str, bounded: bool| {
        let query = [("reads".to_owned(), "bounded-v1".to_owned())];
        let request = V3Request {
            method: "GET",
            path,
            query: if bounded { &query } else { &[] },
            headers: &headers,
            body: b"",
        };
        let response = dispatch_v3_api(&request, &ctx).unwrap();
        assert_eq!(response.status, 200, "{path} bounded={bounded}");
        let body: Value = serde_json::from_slice(&response.body).unwrap();
        let row = match body["threads"].as_array() {
            Some(rows) => rows.iter().find(|row| row["id"] == "t1").cloned(),
            None => Some(body["thread"].clone()),
        };
        // The bounded shell can leave archived rows out.
        row.is_none_or(|row| row["archived"] == true)
    };
    let reads = [
        ("/api/snapshot", true),
        ("/api/snapshot", false),
        ("/api/threads", true),
        ("/api/threads", false),
        ("/api/threads/t1/history", false),
    ];
    let removing = db.removals().remove_threads(&["t1".to_owned()]);
    for (path, bounded) in reads {
        assert!(shows_archived(path, bounded), "{path} bounded={bounded}");
    }
    drop(removing);
    for (path, bounded) in reads {
        assert!(!shows_archived(path, bounded), "{path} bounded={bounded}");
    }

    let receipt_db = rusqlite::Connection::open(tmp.path().join("state.sqlite")).unwrap();
    receipt_db.execute_batch(
        "INSERT INTO thread_runtime_gap_notices VALUES('t2','gap2:s5','suspect','unclean-epoch',1,8,1,50,50);"
    ).unwrap();
    for (command_id, body, outcome) in [
        (
            "ack-legacy",
            br#"{"episodeToken":"gap2:s5"}"#.as_slice(),
            "already",
        ),
        (
            "ack-prefix",
            br#"{"episodeToken":"GAP2:s5"}"#.as_slice(),
            "stale",
        ),
        (
            "ack-epoch",
            br#"{"episodeToken":"gap2:s05"}"#.as_slice(),
            "stale",
        ),
    ] {
        let mut request_headers = headers.clone();
        request_headers.push((REMOTE_COMMAND_ID_HEADER.to_owned(), command_id.to_owned()));
        let response = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/threads/t2/runtime/gap/acknowledge",
                query: &[("notices".to_owned(), "v1".to_owned())],
                headers: &request_headers,
                body,
            },
            &ctx,
        )
        .unwrap();
        assert_eq!(response.status, 200);
        let result: Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(result["outcome"], outcome);
    }
    let mut ack_headers = headers.clone();
    ack_headers.push((
        REMOTE_COMMAND_ID_HEADER.to_owned(),
        "ack-failure".to_owned(),
    ));
    let ack_query = vec![("notices".to_owned(), "v1".to_owned())];
    let ack_body = br#"{"episodeToken":"gap2:s1"}"#;
    let acknowledge = |headers: &[(String, String)]| {
        dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/threads/t1/runtime/gap/acknowledge",
                query: &ack_query,
                headers,
                body: ack_body,
            },
            &ctx,
        )
        .unwrap()
    };
    receipt_db.execute_batch("CREATE TRIGGER deny_claim BEFORE INSERT ON remote_command_receipts BEGIN SELECT RAISE(ABORT, 'claim failed'); END;").unwrap();
    assert_eq!(acknowledge(&ack_headers).status, 503);
    receipt_db.execute_batch("DROP TRIGGER deny_claim; CREATE TRIGGER deny_complete BEFORE UPDATE ON remote_command_receipts BEGIN SELECT RAISE(ABORT, 'complete failed'); END;").unwrap();
    let answered = acknowledge(&ack_headers);
    assert_eq!(answered.status, 200, "the real result survives");
    receipt_db
        .execute_batch("DROP TRIGGER deny_complete")
        .unwrap();
    let replayed = acknowledge(&ack_headers);
    assert_eq!((replayed.status, replayed.body), (200, answered.body));

    receipt_db.execute_batch(
        "INSERT INTO thread_runtime_gap_notices VALUES('t1','invalid-token','suspect','unclean-epoch',1,8,1,50,50);"
    ).unwrap();
    let mut retry_headers = headers.clone();
    retry_headers.push((
        REMOTE_COMMAND_ID_HEADER.to_owned(),
        "ack-read-failure".to_owned(),
    ));
    assert_eq!(acknowledge(&retry_headers).status, 503);
    receipt_db
        .execute_batch("DELETE FROM thread_runtime_gap_notices WHERE thread_id='t1'")
        .unwrap();
    let retried = acknowledge(&retry_headers);
    assert_eq!(retried.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&retried.body).unwrap()["outcome"],
        "stale"
    );

    // History snapshot carries ct1/hr1 cursor and reads=bounded-v1.
    let history_query = vec![
        ("reads".to_owned(), "bounded-v1".to_owned()),
        ("notices".to_owned(), "v1".to_owned()),
        ("projection".to_owned(), "details-v1".to_owned()),
        ("deferBodies".to_owned(), "file_change".to_owned()),
    ];
    let hist = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/threads/t1/history",
            query: &history_query,
            headers: &headers,
            body: &[],
        },
        &ctx,
    )
    .expect("history matched");
    assert_eq!(hist.status, 200);
    let hist_json: Value = serde_json::from_slice(&hist.body).expect("hist json");
    assert_eq!(hist_json["reads"], json!("bounded-v1"));
    assert_eq!(hist_json["historyProjection"], json!("details-v1"));
    assert_eq!(
        hist_json["runtimeItems"][0]["payload"]["metadata"].get("exitCode"),
        Some(&Value::Null)
    );
    let last = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/threads/t1/history/items",
            query: &[
                ("limit".to_owned(), "10".to_owned()),
                ("notices".to_owned(), "v1".to_owned()),
            ],
            headers: &headers,
            body: &[],
        },
        &ctx,
    )
    .unwrap();
    assert_eq!(last.status, 200);
    let page: Value = serde_json::from_slice(&last.body).unwrap();
    assert_eq!(page.get("nextCursor"), Some(&Value::Null));
    assert_eq!(
        page["items"][0]["payload"]["metadata"].get("exitCode"),
        Some(&Value::Null)
    );
    assert!(page["items"][0].get("parentItemId").is_none());
    assert!(hist_json.get("followUpQueue").is_none());
    assert_eq!(
        hist_json["runtimeItems"]
            .as_array()
            .expect("history items")
            .iter()
            .filter_map(|item| item.get("id").and_then(Value::as_str))
            .collect::<Vec<_>>(),
        vec!["cmd-item-1", "file-1"]
    );
    let file = &hist_json["runtimeItems"][1];
    assert_eq!(file["detailsDeferred"], true);
    assert!(file["payload"].get("diff").is_none());
    assert_eq!(file["payload"]["path"], "src/lib.rs");
    assert!(
        hist_json["runtimeResumeCursor"]
            .as_str()
            .is_some_and(|c| c.starts_with("hr1."))
    );

    for (id, name, value, status, code) in [
        ("file-1", "maxBytes", "1", 422, "read_item_too_large"),
        (
            "file-1",
            "projection",
            "bad",
            400,
            "invalid_history_projection",
        ),
        (
            "missing",
            "projection",
            "details-v1",
            404,
            "runtime_item_not_found",
        ),
    ] {
        let response = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: &format!("/api/threads/t1/history/items/{id}"),
                query: &[(name.to_owned(), value.to_owned())],
                headers: &headers,
                body: &[],
            },
            &ctx,
        )
        .expect("detail route");
        assert_eq!(response.status, status);
        let error: Value = serde_json::from_slice(&response.body).expect("detail error");
        assert_eq!(error["error"]["code"], code);
    }

    for (name, raw, status, code) in [
        ("maxBytes", "1", 422, "read_item_too_large"),
        ("maxBytes", "01", 400, "invalid_max_bytes"),
        (
            "maxDecodeBytes",
            "9007199254740992",
            400,
            "invalid_max_decode_bytes",
        ),
        (
            "completedTurnsLimit",
            "501",
            400,
            "invalid_completed_turns_limit",
        ),
    ] {
        let mut query = history_query.clone();
        query.push((name.to_owned(), raw.to_owned()));
        let response = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/threads/t1/history/items",
                query: &query,
                headers: &headers,
                body: &[],
            },
            &ctx,
        )
        .expect("items route");
        assert_eq!(response.status, status, "{name}={raw}");
        let refusal: Value = serde_json::from_slice(&response.body).expect("typed refusal");
        assert_eq!(refusal["error"]["code"], code);
        if status == 422 {
            assert_eq!(refusal["readItem"]["id"], "file-1");
            assert_eq!(refusal["readItem"]["maxBytes"], 1);
        }
    }

    for (limit, expected) in [("500", 200), ("501", 400), ("0", 400), ("bad", 400)] {
        let mut query = history_query.clone();
        query.push(("limit".to_owned(), limit.to_owned()));
        let response = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/threads/t1/history/items",
                query: &query,
                headers: &headers,
                body: &[],
            },
            &ctx,
        )
        .expect("items matched");
        assert_eq!(response.status, expected, "limit={limit}");
    }

    db.apply_thread_runtime_events(
        "t2",
        &[
            json!({"type":"item.started","threadId":"t2","itemId":"q","itemType":"user_message"}),
            json!({"type":"item.started","threadId":"t2","itemId":"tool","itemType":"tool_call"}),
            json!({"type":"item.started","threadId":"t2","itemId":"a","itemType":"assistant_message"}),
        ],
        &events,
    ).unwrap();
    for path in [
        "/api/threads/t2/history/items",
        "/api/threads/t2/history/conversation",
    ] {
        let mut query = vec![
            ("reads".to_owned(), "bounded-v1".to_owned()),
            ("notices".to_owned(), "v1".to_owned()),
            ("limit".to_owned(), "1".to_owned()),
        ];
        let page = |query: &[(String, String)]| {
            let response = dispatch_v3_api(
                &V3Request {
                    method: "GET",
                    path,
                    query,
                    headers: &headers,
                    body: &[],
                },
                &ctx,
            )
            .unwrap();
            assert_eq!(response.status, 200);
            serde_json::from_slice::<Value>(&response.body).unwrap()
        };
        let first = page(&query);
        assert_eq!(first["reads"], "bounded-v1");
        assert!(first["runtimeNotice"].is_object());
        assert_eq!(first["items"].as_array().unwrap().len(), 1);
        assert_eq!(first["items"][0]["id"], "a");
        query.push((
            "beforePosition".to_owned(),
            first["nextCursor"].as_i64().unwrap().to_string(),
        ));
        let second = page(&query);
        if path.ends_with("/conversation") {
            assert_eq!(second["items"][0]["id"], "q");
            assert_eq!(second.get("nextCursor"), Some(&Value::Null));
        } else {
            assert_eq!(second["items"][0]["id"], "tool");
        }
    }

    // A missing revision must not match an empty stamp from a failed read.
    receipt_db
        .execute_batch("ALTER TABLE thread_history_revisions RENAME TO unavailable_revisions")
        .unwrap();
    let mut changes_query = history_query.clone();
    changes_query.push((
        "cursor".to_owned(),
        events.thread_history_cursor("t1", events.current_seq(), ""),
    ));
    let changes = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/threads/t1/history/changes",
            query: &changes_query,
            headers: &headers,
            body: &[],
        },
        &ctx,
    )
    .expect("changes");
    receipt_db
        .execute_batch("ALTER TABLE unavailable_revisions RENAME TO thread_history_revisions")
        .unwrap();
    assert_eq!(changes.status, 200);
    assert_eq!(changes.content_length, None);
    let body: Value = serde_json::from_slice(&changes.body).unwrap();
    assert_eq!(body["kind"], "snapshot");
    assert_eq!(body["snapshot"]["thread"], hist_json["thread"]);
    assert_eq!(body["snapshot"]["runtimeItems"], hist_json["runtimeItems"]);
    assert_eq!(
        body["snapshot"]["completedTurns"],
        hist_json["completedTurns"]
    );
    assert_eq!(
        body["snapshot"]["historyProjection"],
        hist_json["historyProjection"]
    );
    assert!(body["snapshot"].get("runtimeResumeCursor").is_none());

    // Item detail preserves item.streams object.
    let detail_query = vec![("notices".to_owned(), "v1".to_owned())];
    let detail = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/threads/t1/history/items/cmd-item-1",
            query: &detail_query,
            headers: &headers,
            body: &[],
        },
        &ctx,
    )
    .expect("detail matched");
    assert_eq!(detail.status, 200);
    let detail_json: Value = serde_json::from_slice(&detail.body).expect("detail json");
    assert!(detail_json["item"]["streams"].is_object());

    let detail = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/threads/t1/history/items/file-1",
            query: &detail_query,
            headers: &headers,
            body: &[],
        },
        &ctx,
    )
    .expect("file detail matched");
    assert_eq!(detail.status, 200);
    let full: Value = serde_json::from_slice(&detail.body).expect("file detail");
    assert_eq!(full["item"]["payload"]["diff"], "x".repeat(8192));

    // Thread reorder via catalog_intent_v2 succeeds.
    let mut cmd_headers = headers.clone();
    cmd_headers.push((
        REMOTE_COMMAND_ID_HEADER.to_owned(),
        "cmd-reord-1".to_owned(),
    ));
    let reorder_body = serde_json::to_vec(&json!({
        "kind": "reorder", "threadIds": ["t2"],
        "projectId": "p1",
        "targetThreadId": "t1",
        "placement": "before"
    }))
    .expect("reorder json");
    let reorder = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/threads/t2/command",
            query: &[],
            headers: &cmd_headers,
            body: &reorder_body,
        },
        &ctx,
    )
    .expect("reorder matched");
    assert_eq!(reorder.status, 200);
    let sequence = events.current_seq();
    let replay = |body: &[u8]| {
        dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/threads/t2/command",
                query: &[],
                headers: &cmd_headers,
                body,
            },
            &ctx,
        )
        .unwrap()
    };
    assert_eq!(replay(&reorder_body).status, 200);
    assert_eq!(events.current_seq(), sequence);
    let conflict = replay(br#"{"kind":"set-workspace","workspaceId":"w"}"#);
    assert_eq!(conflict.status, 409);
    assert_eq!(
        serde_json::from_slice::<Value>(&conflict.body).unwrap()["error"]["code"],
        "command_id_conflict"
    );
    let operator = auth
        .mint_pairing_with_options(
            crate::auth::PairingOptions {
                scopes: vec!["session:operate".to_owned()],
                label: None,
                ttl_ms: crate::auth::PAIRING_TTL_MS,
                ephemeral: false,
                session_ttl_ms: None,
            },
            false,
        )
        .unwrap()
        .0;
    let access = auth.exchange_pairing(&operator, None, None).unwrap();
    let mut restricted = headers.clone();
    restricted[0].1 = format!("Bearer {}", access["accessToken"].as_str().unwrap());
    let import = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/threads/t2/command",
            query: &[],
            headers: &restricted,
            body: br#"{"kind":"import-session","projectId":"p1","agentKind":"test","model":"m","title":"T","path":"/x","providerSessionId":"s"}"#,
        },
        &ctx,
    )
    .unwrap();
    assert_eq!(import.status, 403);

    // Idempotent delete returns 200 { ok: true } even when thread is absent.
    let del_body = serde_json::to_vec(&json!({ "kind": "delete" })).expect("del json");
    let del = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/threads/absent-thread/command",
            query: &[],
            headers: &headers,
            body: &del_body,
        },
        &ctx,
    )
    .expect("delete matched");
    assert_eq!(del.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&del.body).unwrap(),
        json!({ "ok": true })
    );
}

#[test]
fn exact_gap_identity_survives_reopen_in_a_later_epoch() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("state.sqlite");
    {
        let _db = EmbeddedDb::open(&path).unwrap();
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch("
                INSERT INTO projects(id,name,location_kind,location_path,created_at)
                  VALUES ('p','test','posix','/tmp','2026-01-01');
                INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                  VALUES ('t1','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
                INSERT INTO thread_runtime_gaps(thread_id, episode_id, reason, refused_events, refused_bytes, epoch, created_at)
                VALUES ('t1', '766da4ab-0b20-4456-9cf0-7ee037449218', 'degraded', 2, 42, 0, 7);
                UPDATE runtime_persistence_epoch SET epoch = 5 WHERE id = 1;
            ").unwrap();
    }
    let db = EmbeddedDb::open(&path).unwrap();
    let (gap, _) = db.read_runtime_gap_and_notice("t1").unwrap();
    let gap = gap.unwrap();
    assert_eq!(gap["token"], "gap2:e766da4ab-0b20-4456-9cf0-7ee037449218");
    assert_eq!(gap["source"], "exact");
    assert_eq!(gap["reason"], "degraded");
    assert_eq!(gap["refusedEvents"], 2);
    assert_eq!(gap["refusedBytes"], 42);
    assert_eq!(
        super::check_runtime_notice_gate(&db, "t1", true)
            .unwrap_err()
            .status,
        503
    );
}
#[test]
fn history_gates_fail_closed_when_gap_lookup_fails() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("state.sqlite");
    let db = EmbeddedDb::open(&path).unwrap();
    assert!(super::check_runtime_notice_gate(&db, "t1", true).is_ok());
    let conn = rusqlite::Connection::open(path).unwrap();
    conn.execute_batch("DROP TABLE thread_runtime_gaps")
        .unwrap();
    assert_eq!(
        super::check_runtime_notice_gate(&db, "t1", true)
            .unwrap_err()
            .status,
        503
    );
}
#[test]
fn completed_turn_cursor_round_trips_base64url_json() {
    let encoded = encode_completed_turn_cursor(250);
    assert!(encoded.starts_with("ct1."));
    assert_eq!(decode_completed_turn_cursor(&encoded), Some(250));
    assert_eq!(decode_completed_turn_cursor("ct1.42"), None);
    assert_eq!(
        decode_completed_turn_cursor(&encode_completed_turn_cursor(9_007_199_254_740_992)),
        None
    );
    assert_eq!(
        decode_completed_turn_cursor(&encode_completed_turn_cursor(-1)),
        None
    );
    assert_eq!(decode_completed_turn_cursor("bad"), None);
}

#[test]
fn thread_command_fork_truncates_items_and_turns_and_preserves_source() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();

    let (pairing, _, _) = auth
        .mint_pairing_with_options(
            crate::auth::PairingOptions {
                scopes: OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect(),
                label: None,
                ttl_ms: crate::auth::PAIRING_TTL_MS,
                ephemeral: false,
                session_ttl_ms: None,
            },
            false,
        )
        .expect("mint");
    let token = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange")["accessToken"]
        .as_str()
        .expect("token")
        .to_owned();

    db.upsert_project(
        &json!({
            "id": "p1",
            "name": "Repo",
            "location": { "kind": "posix", "path": "/tmp/repo" },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("project");
    db.upsert_thread(
        &json!({
            "id": "smoke-fork-source",
            "projectId": "p1",
            "title": "Fork smoke source",
            "agentKind": "codex",
            "config": { "model": "smoke-model" },
            "status": "inactive",
            "attention": "none",
            "canResumeWithConfig": true,
            "sessionRef": { "providerSessionId": "sess-src" },
            "archived": false,
            "done": false,
            "starred": false,
            "presentationMode": "gui",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("source thread");
    db.execute_op(
        "replace_thread_runtime_items",
        &json!({
            "threadId": "smoke-fork-source",
            "items": [
                {
                    "id": "fork-user-1",
                    "type": "user_message",
                    "state": "completed",
                    "payload": { "content": [{ "kind": "text", "text": "First source prompt" }] },
                    "streams": {}
                },
                {
                    "id": "fork-answer-1",
                    "type": "assistant_message",
                    "state": "completed",
                    "streams": { "assistant_text": "First source answer" }
                },
                {
                    "id": "fork-user-2",
                    "type": "user_message",
                    "state": "completed",
                    "payload": { "content": [{ "kind": "text", "text": "Later source prompt" }] },
                    "streams": {}
                },
                {
                    "id": "fork-answer-2",
                    "type": "assistant_message",
                    "state": "completed",
                    "streams": { "assistant_text": "Later source answer" }
                }
            ]
        }),
    )
    .expect("seed items");
    db.execute_op(
        "replace_thread_completed_turns",
        &json!({
            "threadId": "smoke-fork-source",
            "turns": [
                {
                    "startedAt": "2026-10-20T10:01:00.000Z",
                    "endedAt": "2026-10-20T10:01:02.000Z",
                    "anchorItemId": "fork-answer-1"
                },
                {
                    "startedAt": "2026-10-20T10:02:00.000Z",
                    "endedAt": "2026-10-20T10:02:02.000Z",
                    "anchorItemId": "fork-answer-2"
                }
            ]
        }),
    )
    .expect("seed turns");

    let ctx = V3DispatchContext {
        owner_generation: "gen-1",
        desktop_id: "desk-1",
        host_label: "Host",
        host_mode: "desktop",
        app_version: "1.0.0",
        http_base_url: "http://127.0.0.1:8080",
        ws_base_url: "ws://127.0.0.1:8080/ws",
        direct_loopback_peer: true,
        forwards: None,
        environments: None,
        db: Some(&db),
        auth: Some(&auth),
        events: &events,
        native_supervisor: None,
        supervisor_bridge: None,
        supervisor_sessions: None,
        provider_dispatcher: None,
        settings: None,
        base_dir: None,
        durable: None,
        uploads: None,
        local_images: None,
        image_store: None,
        uptime_ms: 0,
        requests_total: 0,
        ws_active: 0,
        helpers: None,
        service_support: None,
        native_requests: None,
        host_capabilities: None,
        computer_use: None,
    };

    let headers = vec![
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
        (REMOTE_COMMAND_ID_HEADER.to_owned(), "cmd-fork-1".to_owned()),
    ];
    let fork_body = serde_json::to_vec(&json!({
        "kind": "fork",
        "sourceThreadId": "smoke-fork-source",
        "throughItemId": "fork-answer-1",
        "title": "Forked from answer 1"
    }))
    .expect("fork json");
    let fork_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/threads/fork-thread-1/command",
            query: &[],
            headers: &headers,
            body: &fork_body,
        },
        &ctx,
    )
    .expect("fork matched");
    assert_eq!(
        fork_resp.status,
        200,
        "{}",
        String::from_utf8_lossy(&fork_resp.body)
    );
    let fork_json: Value = serde_json::from_slice(&fork_resp.body).expect("fork resp json");
    assert_eq!(fork_json["ok"], json!(true));
    assert_eq!(
        fork_json["thread"]["forkedFrom"]["threadId"],
        json!("smoke-fork-source")
    );
    assert_eq!(
        fork_json["thread"]["forkedFrom"]["throughItemId"],
        json!("fork-answer-1")
    );
    assert_eq!(
        fork_json["thread"]["forkedFrom"]["inheritedTurnCount"],
        json!(1)
    );
    assert_eq!(fork_json["thread"]["canResumeWithConfig"], json!(true));
    assert!(fork_json["thread"].get("sessionRef").is_none());

    // Idempotent replay returns the same 200 response.
    let replay_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/threads/fork-thread-1/command",
            query: &[],
            headers: &headers,
            body: &fork_body,
        },
        &ctx,
    )
    .expect("replay matched");
    assert_eq!(replay_resp.status, 200);
    assert_eq!(replay_resp.body, fork_resp.body);

    // Verify forked history has only the kept prefix and source history is unchanged.
    let hist_headers = vec![
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    let hist_query = vec![
        ("reads".to_owned(), "bounded-v1".to_owned()),
        ("notices".to_owned(), "v1".to_owned()),
    ];
    let fork_hist = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/threads/fork-thread-1/history",
            query: &hist_query,
            headers: &hist_headers,
            body: &[],
        },
        &ctx,
    )
    .expect("fork hist matched");
    assert_eq!(fork_hist.status, 200);
    let fork_hist_json: Value = serde_json::from_slice(&fork_hist.body).expect("fork hist");
    let fork_item_ids: Vec<&str> = fork_hist_json["runtimeItems"]
        .as_array()
        .expect("fork items")
        .iter()
        .filter_map(|i| i.get("id").and_then(Value::as_str))
        .collect();
    assert_eq!(fork_item_ids, vec!["fork-user-1", "fork-answer-1"]);
    assert_eq!(
        fork_hist_json["completedTurns"]
            .as_array()
            .expect("fork turns")
            .len(),
        1
    );

    let src_hist = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/threads/smoke-fork-source/history",
            query: &hist_query,
            headers: &hist_headers,
            body: &[],
        },
        &ctx,
    )
    .expect("src hist matched");
    assert_eq!(src_hist.status, 200);
    let src_hist_json: Value = serde_json::from_slice(&src_hist.body).expect("src hist");
    let src_item_ids: Vec<&str> = src_hist_json["runtimeItems"]
        .as_array()
        .expect("src items")
        .iter()
        .filter_map(|i| i.get("id").and_then(Value::as_str))
        .collect();
    assert_eq!(
        src_item_ids,
        vec![
            "fork-user-1",
            "fork-answer-1",
            "fork-user-2",
            "fork-answer-2"
        ]
    );

    // Missing throughItemId returns 404 item_not_found.
    let mut missing_headers = hist_headers;
    missing_headers.push((
        REMOTE_COMMAND_ID_HEADER.to_owned(),
        "cmd-fork-missing-item".to_owned(),
    ));
    let missing_body = serde_json::to_vec(&json!({
        "kind": "fork",
        "sourceThreadId": "smoke-fork-source",
        "throughItemId": "no-such-item",
        "title": "Bad fork"
    }))
    .expect("missing json");
    let missing_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/threads/fork-thread-missing/command",
            query: &[],
            headers: &missing_headers,
            body: &missing_body,
        },
        &ctx,
    )
    .expect("missing matched");
    assert_eq!(missing_resp.status, 404);
}

#[cfg(unix)]
#[test]
fn start_existing_ensure_running_allows_empty_prompt_hydrates_persisted_and_rejects_new_input() {
    let tmp = tempfile::tempdir().expect("temp dir");
    let db = std::sync::Arc::new(
        crate::db::EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db"),
    );
    let events = std::sync::Arc::new(crate::events::EventBus::new());
    let auth = crate::auth::AuthStore::open(&tmp.path().join("auth.json"));
    let scrollback = std::sync::Arc::new(
        crate::scrollback::TerminalScrollbackPersistence::with_defaults(std::sync::Arc::clone(&db)),
    );
    let sessions = std::sync::Arc::new(poracode_supervisor::SupervisorSessionRegistry::new());
    let supervisor = std::sync::Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
        tmp.path().join("home"),
        std::sync::Arc::clone(&db),
        std::sync::Arc::clone(&events),
        scrollback,
        sessions,
    ));

    let (pairing, _, _) = auth
        .mint_pairing_with_options(
            crate::auth::PairingOptions {
                scopes: OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect(),
                label: None,
                ttl_ms: crate::auth::PAIRING_TTL_MS,
                ephemeral: false,
                session_ttl_ms: None,
            },
            false,
        )
        .expect("mint");
    let token = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange")["accessToken"]
        .as_str()
        .expect("token")
        .to_owned();

    let repo_dir = tmp.path().join("repo");
    let worktree_dir = tmp.path().join("repo-wt");
    std::fs::create_dir_all(&repo_dir).expect("repo dir");
    std::fs::create_dir_all(&worktree_dir).expect("worktree dir");
    db.upsert_project(
        &json!({
            "id": "p-reopen",
            "name": "Repo",
            "location": { "kind": "posix", "path": repo_dir },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("project");
    db.upsert_thread(
        &json!({
            "id": "old-term-1",
            "projectId": "p-reopen",
            "title": "Old thread",
            "agentKind": "claude",
            "config": { "model": "sonnet" },
            "sessionRef": { "providerSessionId": "old-sess-1", "discoveredAt": "2026-01-01T00:00:00.000Z" },
            "worktreePath": worktree_dir,
            "status": "idle",
            "attention": "none",
            "canResumeWithConfig": true,
            "archived": false,
            "done": false,
            "starred": false,
            "presentationMode": "terminal",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("thread");

    let headers = vec![
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    let ctx = V3DispatchContext {
        owner_generation: "gen-1",
        desktop_id: "desk-1",
        host_label: "Host",
        host_mode: "desktop",
        app_version: "1.0.0",
        http_base_url: "http://127.0.0.1:8080",
        ws_base_url: "ws://127.0.0.1:8080/ws",
        direct_loopback_peer: true,
        forwards: None,
        environments: None,
        db: Some(db.as_ref()),
        auth: Some(&auth),
        events: events.as_ref(),
        native_supervisor: Some(&supervisor),
        supervisor_bridge: None,
        supervisor_sessions: None,
        provider_dispatcher: None,
        settings: None,
        base_dir: None,
        durable: None,
        uploads: None,
        local_images: None,
        image_store: None,
        uptime_ms: 0,
        requests_total: 0,
        ws_active: 0,
        helpers: None,
        service_support: None,
        native_requests: None,
        host_capabilities: None,
        computer_use: None,
    };

    // 1. Persisted metadata is hydrated including worktreePath location & sessionRef.
    let hydrated = build_reopen_launch_payload(
        &db,
        "old-term-1",
        &json!({ "threadId": "old-term-1", "prompt": "", "segments": [], "ensureRunning": true }),
    )
    .expect("hydrated launch");
    assert_eq!(hydrated["projectLocation"]["path"], json!(worktree_dir));
    assert_eq!(hydrated["agentKind"], json!("claude"));
    assert_eq!(hydrated["config"], json!({ "model": "sonnet" }));
    assert_eq!(
        hydrated["sessionRef"]["providerSessionId"],
        json!("old-sess-1")
    );
    assert_eq!(hydrated["canResumeWithConfig"], json!(true));

    // 2. Start the terminal thread live with a harmless command, then reopen via /api/threads/start with prompt: "" & segments: [].
    supervisor
        .try_dispatch(
            "startThread",
            &json!({
                "threadId": "old-term-1",
                "projectLocation": { "kind": "posix", "path": worktree_dir },
                "agentKind": "claude",
                "presentationMode": "terminal",
                "commandOverride": "/bin/sh",
                "argsOverride": ["-c", "sleep 5"],
                "config": { "model": "sonnet" },
                "prompt": "",
                "initialSize": { "cols": 120, "rows": 30 }
            }),
        )
        .expect("start live")
        .expect("live thread ok");

    let reopen = json!({
        "threadId": "old-term-1",
        "projectLocation": { "kind": "posix", "path": repo_dir },
        "agentKind": "claude",
        "config": { "model": "sonnet" },
        "prompt": "",
        "segments": [],
        "initialSize": { "cols": 120, "rows": 30 },
        "ensureRunning": true
    });
    let ok_body = serde_json::to_vec(&reopen).expect("ok json");
    let ok_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/threads/start",
            query: &[],
            headers: &headers,
            body: &ok_body,
        },
        &ctx,
    )
    .expect("route matched");
    assert_eq!(ok_resp.status, 200);
    let ok_json: Value = serde_json::from_slice(&ok_resp.body).expect("ok parse");
    assert_eq!(ok_json["threadId"], json!("old-term-1"));

    // 3. Reopen with non-empty prompt, segments, providerSwitch, or userMessageItemId returns 400 invalid_reopen.
    for (field, value) in [
        ("prompt", json!("hello")),
        ("segments", json!([{ "kind": "text", "content": "hello" }])),
        ("providerSwitch", json!({ "fromAgentKind": "claude" })),
        ("userMessageItemId", json!("item-1")),
    ] {
        let mut bad_payload = reopen.clone();
        bad_payload[field] = value;
        let bad_body = serde_json::to_vec(&bad_payload).expect("bad json");
        let bad_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/threads/start",
                query: &[],
                headers: &headers,
                body: &bad_body,
            },
            &ctx,
        )
        .expect("bad route matched");
        assert_eq!(bad_resp.status, 400);
        let bad_json: Value = serde_json::from_slice(&bad_resp.body).expect("bad parse");
        assert_eq!(bad_json["error"]["code"], json!("invalid_reopen"));
    }

    supervisor.clean_shutdown();
}

#[test]
fn handle_agent_vision_serves_computer_use_vision_when_active() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("open db");
    let events = EventBus::new();
    db.upsert_project(
        &json!({
            "id": "p-vision",
            "name": "Vision Project",
            "path": dir.path(),
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("project");
    db.upsert_thread(
        &json!({
            "id": "cu-vision-thread",
            "projectId": "p-vision",
            "title": "Vision thread",
            "agentKind": "claude",
            "status": "working",
            "attention": "none",
            "archived": false,
            "done": false,
            "starred": false,
            "presentationMode": "gui",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("create thread");

    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let (pairing, _, _) = auth
        .mint_pairing_with_options(
            crate::auth::PairingOptions {
                scopes: vec!["session:read".to_owned()],
                label: None,
                ttl_ms: crate::auth::PAIRING_TTL_MS,
                ephemeral: false,
                session_ttl_ms: None,
            },
            false,
        )
        .expect("mint");
    let token = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange")["accessToken"]
        .as_str()
        .expect("token")
        .to_owned();

    let service = std::sync::Arc::new(crate::computer_use::ComputerUseService::new());
    let driver = std::sync::Arc::new(
        crate::computer_use::dispatch::test_support::MockComputerUseDriver::default(),
    );
    *driver.window_state.lock().expect("window_state") =
        Some(crate::computer_use::ComputerUseWindowState {
            accessibility: Value::Null,
            mode: Some("passive".to_owned()),
            notes: None,
            screenshots: vec![crate::computer_use::ComputerUseScreenshot {
                data: "AQID".to_owned(),
                mime_type: "image/jpeg".to_owned(),
                extra: Map::new(),
            }],
            window: crate::computer_use::ComputerUseWindow {
                app: "TextEdit".to_owned(),
                id: 7.0,
                title: Some("Notes".to_owned()),
                x: None,
                y: None,
                width: None,
                height: None,
                minimized: None,
                extra: Map::new(),
            },
            extra: Map::new(),
        });
    let cfg = crate::computer_use::ComputerUseConfig {
        helper_root_dir: dir.path().join("helper"),
        state_dir: dir.path().join("cu-state"),
        locked_use_resources_dir: None,
        observation_settle_ms: Some(0),
    };
    let info = service
        .start_with_driver(driver, &cfg, false, false)
        .expect("start computer use");

    // Trigger one get_window_state call via MCP so vision store records the thread.
    let mcp_body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": "get_window_state",
            "arguments": {
                "window": { "app": "TextEdit", "id": 7 }
            }
        }
    });
    let call_url = format!("{}/mcp?thread=cu-vision-thread", info.url);
    let addr = call_url
        .trim_start_matches("http://")
        .split('/')
        .next()
        .expect("addr");
    let mut stream = std::net::TcpStream::connect(addr).expect("connect mcp");
    let body_bytes = serde_json::to_vec(&mcp_body).expect("json");
    let req_bytes = format!(
        "POST /mcp?thread=cu-vision-thread HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        info.token,
        body_bytes.len()
    );
    use std::io::{Read as _, Write as _};
    stream.write_all(req_bytes.as_bytes()).expect("write head");
    stream.write_all(&body_bytes).expect("write body");
    let mut raw_reply = Vec::new();
    stream.read_to_end(&mut raw_reply).expect("read reply");
    assert!(String::from_utf8_lossy(&raw_reply).contains("200 OK"));

    let ctx = V3DispatchContext {
        owner_generation: "gen-1",
        desktop_id: "desk-1",
        host_label: "Host",
        host_mode: "desktop",
        app_version: "1.0.0",
        http_base_url: "http://127.0.0.1:8080",
        ws_base_url: "ws://127.0.0.1:8080/ws",
        direct_loopback_peer: true,
        forwards: None,
        environments: None,
        db: Some(&db),
        auth: Some(&auth),
        events: &events,
        native_supervisor: None,
        supervisor_bridge: None,
        supervisor_sessions: None,
        provider_dispatcher: None,
        settings: None,
        base_dir: None,
        durable: None,
        uploads: None,
        local_images: None,
        image_store: None,
        uptime_ms: 0,
        requests_total: 0,
        ws_active: 0,
        helpers: None,
        service_support: None,
        native_requests: None,
        host_capabilities: None,
        computer_use: Some(&service),
    };
    let headers = vec![("authorization".to_owned(), format!("Bearer {token}"))];
    let resp = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/threads/cu-vision-thread/agent-vision",
            query: &[],
            headers: &headers,
            body: &[],
        },
        &ctx,
    )
    .expect("vision route matched");
    assert_eq!(resp.status, 200);
    let parsed: Value = serde_json::from_slice(&resp.body).expect("vision json");
    assert_eq!(parsed["source"], json!("computer"));
    assert_eq!(parsed["toolName"], json!("get_window_state"));
    assert_eq!(parsed["target"], json!("Notes"));
    assert_eq!(parsed["image"], json!("data:image/jpeg;base64,AQID"));

    service.dispose();
}

fn context<'a>(
    db: &'a EmbeddedDb,
    auth: &'a AuthStore,
    events: &'a EventBus,
) -> V3DispatchContext<'a> {
    V3DispatchContext {
        owner_generation: "gen-1",
        desktop_id: "desk-1",
        host_label: "Host",
        host_mode: "desktop",
        app_version: "1.0.0",
        http_base_url: "http://127.0.0.1:8080",
        ws_base_url: "ws://127.0.0.1:8080/ws",
        direct_loopback_peer: true,
        forwards: None,
        environments: None,
        db: Some(db),
        auth: Some(auth),
        events,
        native_supervisor: None,
        supervisor_bridge: None,
        supervisor_sessions: None,
        provider_dispatcher: None,
        settings: None,
        base_dir: None,
        durable: None,
        uploads: None,
        local_images: None,
        image_store: None,
        uptime_ms: 0,
        requests_total: 0,
        ws_active: 0,
        helpers: None,
        service_support: None,
        native_requests: None,
        host_capabilities: None,
        computer_use: None,
    }
}

#[test]
fn starting_a_saved_thread_keeps_what_belongs_to_it() {
    const NOW: &str = "2026-01-01T00:00:00.000Z";
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("state.sqlite");
    let db = EmbeddedDb::open(&path).unwrap();
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();
    let ctx = context(&db, &auth, &events);
    let project = json!({
        "id": "p", "name": "P", "createdAt": NOW,
        "location": { "kind": "posix", "path": "/repo" },
    });
    db.upsert_project(&project, 0, &events).unwrap();
    let thread = json!({
        "id": "t", "projectId": "p", "title": "Mine", "agentKind": "sample",
        "config": { "model": "m1", "pluginOverrides": { "x": false } },
        "status": "idle", "attention": "none", "starred": true, "presentationMode": "gui",
        "worktreePath": "/trees/a", "createdAt": NOW, "updatedAt": NOW,
    });
    db.upsert_thread(&thread, 7, &events).unwrap();
    let start = |extra: Value| {
        let mut body = json!({
            "projectId": "p", "agentKind": "sample", "config": { "model": "m2" }, "prompt": "go",
        });
        for (key, value) in extra.as_object().unwrap() {
            body[key] = value.clone();
        }
        persist_and_prepare_thread_start(&ctx, &db, "t", &body)
    };

    let refused = start(json!({ "worktreePath": "/trees/b" })).unwrap_err();
    assert_eq!(refused.status, 409);
    let launch = start(json!({ "worktreePath": "/trees/a/" })).unwrap();
    assert_eq!(launch["projectLocation"]["path"], "/trees/a");
    let saved = db.execute_op("read_thread", &json!({ "id": "t" })).unwrap();
    assert_eq!(saved["title"], "Mine");
    assert_eq!(saved["starred"], true);
    assert_eq!(saved["status"], "launching");
    assert_eq!(saved["config"]["model"], "m2");
    assert_eq!(saved["config"]["pluginOverrides"]["x"], false);
    let order: i64 = rusqlite::Connection::open(&path)
        .unwrap()
        .query_row("SELECT sort_order FROM threads", [], |row| row.get(0))
        .unwrap();
    assert_eq!(order, 7);
}

#[test]
fn a_new_thread_is_named_after_its_prompt() {
    let tmp = tempfile::tempdir().unwrap();
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).unwrap();
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();
    let ctx = context(&db, &auth, &events);
    let project = json!({
        "id": "p", "name": "P", "createdAt": "2026-01-01T00:00:00.000Z",
        "location": { "kind": "posix", "path": "/repo" },
    });
    db.upsert_project(&project, 0, &events).unwrap();
    for (id, prompt, title) in [("a", "fix\n  it", "fix it"), ("b", " ", "New thread")] {
        let body = json!({ "projectId": "p", "agentKind": "sample", "prompt": prompt });
        let launch = persist_and_prepare_thread_start(&ctx, &db, id, &body).unwrap();
        assert_eq!(launch["title"], title);
    }
}

#[test]
fn only_a_thread_started_without_a_title_gets_one_generated() {
    let tmp = tempfile::tempdir().unwrap();
    let (svc, _lease, requests) = crate::durable::launching(tmp.path(), |_| Ok(json!({})));
    let (db, events) = crate::durable::tests::shared_state(&svc);
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let mut ctx = context(&db, &auth, &events);
    ctx.durable = Some(&svc);
    let project = json!({
        "id": "p", "name": "P", "createdAt": "2026-01-01T00:00:00.000Z",
        "location": { "kind": "posix", "path": "/repo" },
    });
    db.upsert_project(&project, 0, &events).unwrap();
    let mut body = json!({
        "projectId": "p", "agentKind": "sample", "prompt": "fix it", "title": "Mine",
    });
    persist_and_prepare_thread_start(&ctx, &db, "named", &body).unwrap();
    let quiet = std::time::Duration::from_millis(200);
    assert!(requests.recv_timeout(quiet).is_err());
    body.as_object_mut().unwrap().remove("title");
    persist_and_prepare_thread_start(&ctx, &db, "untitled", &body).unwrap();
    let (method, _) = requests
        .recv_timeout(std::time::Duration::from_secs(10))
        .unwrap();
    assert_eq!(method, "getAgentStatuses");
}

#[test]
fn a_title_drops_the_command_its_agent_declares_wherever_the_agent_runs() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();
    let (bridge, _requests) = crate::supervisor_bridge::fake::supervisor(|_, _| {
        let row = |command: &str| json!([{"kind":"sample", "capabilities":{"threadTitleCommands":[{"command":command}]}}]);
        Ok(json!({"windows":row("goal"), "wsl":row("plan")}))
    });
    let mut ctx = crate::http_v3::tests::test_ctx(&db, &auth, &events);
    ctx.supervisor_bridge = Some(&bridge);
    let title = |location: Value, prompt: &str| {
        super::start::derived_title(&ctx, &json!("sample"), &location, &json!({"prompt":prompt}))
    };
    let host = json!({"kind":"posix", "path":"/work"});
    let wsl = json!({"kind":"wsl", "distro":"Ubuntu", "linuxPath":"/work"});
    assert_eq!(title(host.clone(), "/goal ship it"), "ship it");
    assert_eq!(title(host, "/plan ship it"), "/plan ship it");
    assert_eq!(title(wsl.clone(), "/plan ship it"), "ship it");
    assert_eq!(title(wsl, "/goal ship it"), "/goal ship it");
}

#[test]
fn a_retired_runtime_is_refused_and_a_saved_session_stays_pinned() {
    let tmp = tempfile::tempdir().unwrap();
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).unwrap();
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();
    let ctx = context(&db, &auth, &events);
    let project = json!({
        "id": "p", "name": "P", "createdAt": "2026-01-01T00:00:00.000Z",
        "location": { "kind": "posix", "path": "/repo" },
    });
    db.upsert_project(&project, 0, &events).unwrap();
    for (id, variant) in [("old", "retired"), ("kept", "sdk")] {
        let thread = json!({
            "id": id, "projectId": "p", "title": "T", "agentKind": "grok",
            "config": { "model": "m", "runtimeVariant": variant },
            "sessionRef": { "providerSessionId": format!("sdk:{id}"), "discoveredAt": "2026-01-01T00:00:00.000Z" },
            "status": "idle", "attention": "none", "presentationMode": "gui",
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z",
        });
        db.upsert_thread(&thread, 0, &events).unwrap();
    }
    let body = json!({ "projectId": "p", "agentKind": "grok", "config": { "model": "m" } });

    let refused = build_reopen_launch_payload(&db, "old", &json!({})).unwrap_err();
    assert_eq!(refused.status, 400);
    assert!(String::from_utf8_lossy(&refused.body).contains("unsupported_runtime_selection"));
    assert!(persist_and_prepare_thread_start(&ctx, &db, "old", &body).is_err());
    assert!(start::refuse_unsupported_start(&db, "old", &body).is_err());
    // Nothing was written for the refused thread.
    let saved = db
        .execute_op("read_thread", &json!({ "id": "old" }))
        .unwrap();
    assert_eq!(saved["status"], "idle");

    let launch = persist_and_prepare_thread_start(&ctx, &db, "kept", &body).unwrap();
    assert_eq!(launch["config"]["runtimeVariant"], "sdk");
    assert_eq!(launch["sessionRef"]["providerSessionId"], "sdk:kept");
    let mut other = body.clone();
    other["agentKind"] = json!("claude");
    let refused = persist_and_prepare_thread_start(&ctx, &db, "kept", &other).unwrap_err();
    assert_eq!(refused.status, 409);
}

#[test]
fn older_items_requests_keep_tool_runs_whole_and_a_group_can_be_cleared() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();
    let ctx = test_ctx(&db, &auth, &events);
    let headers = [
        (
            "authorization".to_owned(),
            format!("Bearer {}", mint_token(&auth, &OPERATOR_SCOPES)),
        ),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    let send = |method: &str, path: &str, query: &[(String, String)], body: &[u8]| {
        let request = V3Request {
            method,
            path,
            query,
            headers: &headers,
            body,
        };
        let response = dispatch_v3_api(&request, &ctx).expect("route");
        let body: Value = serde_json::from_slice(&response.body).expect("json");
        assert_eq!(response.status, 200, "{path}: {body}");
        body
    };
    db.upsert_project(
        &json!({
            "id": "p", "name": "Repo", "createdAt": "2026-01-01T00:00:00.000Z",
            "location": { "kind": "posix", "path": "/tmp/repo" }
        }),
        0,
        &events,
    )
    .expect("project");
    db.upsert_thread(
        &json!({
            "id": "t", "projectId": "p", "title": "t", "agentKind": "claude",
            "config": { "model": "m" }, "status": "idle", "attention": "none",
            "canResumeWithConfig": false, "archived": false, "done": false, "starred": false,
            "groupId": "g", "groupName": "G",
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("thread");
    let items = [
        ("u1", "user_message"),
        ("c1", "tool_call"),
        ("c2", "tool_call"),
        ("c3", "tool_call"),
        ("a1", "assistant_message"),
    ]
    .map(|(id, kind)| json!({"type":"item.started","threadId":"t","itemId":id,"itemType":kind,"payload":{"name":id}}));
    db.apply_thread_runtime_events("t", &items, &events)
        .expect("items");

    for (query, expected) in [
        ([("limit", "2")].as_slice(), ["c1", "c2", "c3", "a1"]),
        (
            &[("limit", "1"), ("targetTimelineEntryCount", "2")],
            ["c1", "c2", "c3", "a1"],
        ),
    ] {
        let query: Vec<(String, String)> = query
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect();
        let page = send("GET", "/api/threads/t/history/items", &query, b"");
        let ids: Vec<&str> = page["items"]
            .as_array()
            .expect("items")
            .iter()
            .filter_map(|item| item["id"].as_str())
            .collect();
        assert_eq!(ids, expected, "{query:?}");
        assert_eq!(page["hasMore"], true);
    }

    send(
        "POST",
        "/api/threads/t/command",
        &[],
        br#"{"kind":"set-group"}"#,
    );
    let thread = db.execute_op("read_thread", &json!({ "id": "t" }));
    let thread = thread.expect("thread");
    assert!(thread.to_string().contains("\"title\":\"t\""), "{thread}");
    assert!(!thread.to_string().contains("groupId"), "{thread}");
}

#[test]
fn new_and_reopened_threads_apply_launch_restrictions_without_persisting_them() {
    let dir = tempfile::tempdir().unwrap();
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap();
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = EventBus::new();
    let ctx = context(&db, &auth, &events);
    db.upsert_project(
        &json!({"id":"p","name":"P","createdAt":"2026-01-01T00:00:00.000Z",
        "location":{"kind":"posix","path":"/repo"}}),
        0,
        &events,
    )
    .unwrap();
    let limits = json!({
        "disabledBuiltInMcpServerIds":["browser"],
        "invariantDisabledBuiltInMcpServerIds":["chrome"],
        "disabledBuiltInMcpTools":{"app-controls":["send_to_thread"]}
    });
    let mut body = limits.clone();
    body["projectId"] = json!("p");
    body["agentKind"] = json!("sample");
    body["config"] = json!({"model":"default"});
    let launched = persist_and_prepare_thread_start(&ctx, &db, "t", &body).unwrap();
    let reopened = build_reopen_launch_payload(&db, "t", &limits).unwrap();
    let ordinary = build_reopen_launch_payload(&db, "t", &json!({})).unwrap();
    assert_eq!(LAUNCH_RESTRICTIONS.len(), limits.as_object().unwrap().len());
    for key in LAUNCH_RESTRICTIONS {
        assert_eq!(launched[key], limits[key]);
        assert_eq!(reopened[key], limits[key]);
        assert!(ordinary.get(key).is_none());
    }
}
