use super::*;

#[test]
fn relay_requests_never_receive_direct_loopback_privileges() {
    let peer: SocketAddr = "127.0.0.1:12345".parse().expect("peer");
    let mut request = v1_request("GET", "/ws", "token");
    assert!(is_direct_loopback(&request, peer, &state()));
    request
        .headers
        .push(("x-poracode-relay-request".into(), "1".into()));
    assert!(!is_direct_loopback(&request, peer, &state()));
    assert!(
        matches!(ws_dispatch(&request, peer, &state()), Dispatch::Respond(response) if response.status == 403)
    );
    request.headers.pop();
    let remote: SocketAddr = "192.0.2.1:12345".parse().expect("peer");
    assert!(!is_direct_loopback(&request, remote, &state()));
}
fn state() -> ServerState {
    ServerState::new("owner-gen".to_owned(), json!({}))
}

#[test]
fn project_notes_storage_failures_are_sanitized() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("state.sqlite");
    let db = EmbeddedDb::open(&path).expect("open db");
    db.execute_op(
        "upsert_project",
        &json!({"project":{"id":"p1","name":"P","location":{"kind":"posix","path":"/tmp/p1"},"createdAt":"2026-01-01T00:00:00.000Z"},"sortOrder":0}),
    ).expect("project");
    let external = rusqlite::Connection::open(path).expect("external db");
    external.execute_batch(
        "CREATE TRIGGER deny_notes BEFORE INSERT ON project_notes BEGIN SELECT RAISE(ABORT, 'private storage detail'); END;"
    ).expect("deny notes");
    let state = state();
    for (path, body, guarded) in [
        (
            "/api/projects/p1/notes",
            json!({"replacement":{"doc":"text","todos":[]}}),
            true,
        ),
        (
            "/api/v1/projects/p1/notes",
            json!({"replacement":{"doc":"text","todos":[]}}),
            true,
        ),
        (
            "/api/v1/projects/p1/notes",
            json!({"doc":"text","todos":[]}),
            false,
        ),
    ] {
        let request = request_with_body("PUT", path, "", body);
        let response = if path.starts_with("/api/v1/") {
            put_v1_project_notes(&request, &state, &db, "p1")
        } else {
            put_project_notes(&request, &state, &db, "p1")
        };
        assert_eq!(response.status, 500);
        let body: Value = serde_json::from_slice(&response.body).expect("response");
        assert_eq!(body["error"]["code"], "database_error");
        assert!(!body.to_string().contains("private storage detail"));
        let missing = if guarded {
            put_project_notes(&request, &state, &db, "missing")
        } else {
            put_v1_project_notes(&request, &state, &db, "missing")
        };
        assert_eq!(missing.status, 404);
    }
    let invalid = request_with_body("PUT", "/api/projects/p1/notes", "", json!({}));
    assert_eq!(put_project_notes(&invalid, &state, &db, "p1").status, 400);
    assert_eq!(
        put_v1_project_notes(&invalid, &state, &db, "p1").status,
        400
    );
    assert_eq!(state.events.current_seq(), 0);
}

/// Bind the folder first, so it is deleted after the state has closed its files.
fn state_with_auth() -> (tempfile::TempDir, ServerState, Arc<AuthStore>, String) {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
    let grant = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange");
    let access = grant["accessToken"].as_str().expect("access").to_owned();
    let state = ServerState::new("owner-gen".to_owned(), json!({})).with_auth(Arc::clone(&auth));
    (dir, state, auth, access)
}

fn v1_request(method: &str, path: &str, access: &str) -> Request {
    Request {
        method: method.to_owned(),
        raw_target: path.to_owned(),
        path: path.to_owned(),
        query: Vec::new(),
        headers: vec![("authorization".to_owned(), format!("Bearer {access}"))],
        body: hyper::body::Bytes::from_static(b"{}"),
    }
}

fn request_with_body(method: &str, path: &str, access: &str, body: Value) -> Request {
    Request {
        method: method.to_owned(),
        raw_target: path.to_owned(),
        path: path.to_owned(),
        query: Vec::new(),
        headers: vec![("authorization".to_owned(), format!("Bearer {access}"))],
        body: body.to_string().into_bytes().into(),
    }
}

fn request_with_query(method: &str, path: &str, access: &str, query: &[(&str, &str)]) -> Request {
    let query_str = query
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&");
    let raw_target = if query_str.is_empty() {
        path.to_owned()
    } else {
        format!("{path}?{query_str}")
    };
    Request {
        method: method.to_owned(),
        raw_target,
        path: path.to_owned(),
        query: query
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect(),
        headers: vec![("authorization".to_owned(), format!("Bearer {access}"))],
        body: hyper::body::Bytes::from_static(b"{}"),
    }
}

fn ingress_request(secret: Option<&str>, method: &str, body: Vec<u8>) -> Request {
    Request {
        method: method.to_owned(),
        raw_target: "/v1/agent-event".to_owned(),
        path: "/v1/agent-event".to_owned(),
        query: Vec::new(),
        headers: secret
            .map(|secret| ("authorization".to_owned(), format!("Bearer {secret}")))
            .into_iter()
            .collect(),
        body: body.into(),
    }
}

fn loopback_peer() -> SocketAddr {
    "127.0.0.1:50123".parse().expect("loopback peer")
}

fn next_event(receiver: &std::sync::mpsc::Receiver<(u64, String)>) -> Value {
    let frame = receiver.recv().expect("event frame");
    serde_json::from_str(&frame.1).expect("event frame JSON")
}

#[test]
fn v1_mutations_require_operate_scope_even_for_post_and_delete() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
    let grant = auth
        .exchange_pairing(&pairing, Some(&["session:read".to_owned()]), None)
        .expect("read-only exchange");
    let read_access = grant["accessToken"].as_str().expect("access").to_owned();
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let state = ServerState::new("owner-gen".to_owned(), json!({}))
        .with_db(db)
        .with_auth(auth);
    for (method, path) in [
        ("PUT", "/api/v1/projects/p1/notes"),
        ("POST", "/api/v1/projects"),
        ("DELETE", "/api/v1/projects/p1"),
        ("POST", "/api/v1/threads"),
        ("PATCH", "/api/v1/threads/t1"),
        ("DELETE", "/api/v1/threads/t1"),
        ("POST", "/api/v1/threads/t1/runtime-events"),
        ("DELETE", "/api/v1/auth/sessions/session-1"),
        ("POST", "/api/v1/schedules"),
        ("DELETE", "/api/v1/schedules/s1"),
        ("POST", "/api/v1/pr-watches"),
        ("DELETE", "/api/v1/pr-watches/p1:1"),
        ("POST", "/api/v1/memory/entries"),
        ("DELETE", "/api/v1/memory/entries/m1"),
        ("POST", "/api/v1/usage/events"),
    ] {
        let response = api_dispatch(&v1_request(method, path, &read_access), &state);
        assert_eq!(response.status, 403, "{method} {path}");
        let body: Value = serde_json::from_slice(&response.body).expect("error body");
        assert_eq!(body["error"]["code"], json!("missing_scope"), "{body}");
    }
}

#[test]
fn v1_project_writes_require_the_project_scope() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
    let scopes = ["session:read".to_owned(), "session:operate".to_owned()];
    let grant = auth
        .exchange_pairing(&pairing, Some(&scopes), None)
        .expect("exchange");
    let access = grant["accessToken"].as_str().expect("access").to_owned();
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let state = ServerState::new("owner-gen".to_owned(), json!({}))
        .with_db(db)
        .with_auth(auth);
    for (method, path) in [
        ("POST", "/api/v1/projects"),
        ("DELETE", "/api/v1/projects/p1"),
    ] {
        let response = api_dispatch(&v1_request(method, path, &access), &state);
        assert_eq!(response.status, 403, "{method} {path}");
    }
}

#[test]
fn v1_schedules_need_terminal_access_for_any_spelling_of_a_shell_action() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let (_dir, state, auth, access) = state_with_auth();
    let state = state.with_db(Arc::clone(&db));
    let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
    let scopes = ["session:read".to_owned(), "session:operate".to_owned()];
    let grant = auth
        .exchange_pairing(&pairing, Some(&scopes), None)
        .expect("exchange");
    let limited = grant["accessToken"].as_str().expect("access");
    let post = |token: &str, action: Value, version: Value| {
        let task = json!({
            "id": "s1", "name": "Run", "prompt": "echo hi", "agentKind": "shell",
            "config": { "model": "shell" }, "enabled": true, "projectId": null,
            "recurrence": { "kind": "hourly", "minute": 0 },
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z",
            "automation": {
                "version": version, "action": action, "mode": { "kind": "new-thread" },
                "maxRuntimeSeconds": 60, "maxIterations": null, "stopOnError": false,
                "misfirePolicy": "coalesce", "retryPolicy": { "kind": "none" },
                "completionPolicy": { "kind": "none" },
            },
        });
        let request = request_with_body("POST", "/api/v1/schedules", token, task);
        api_dispatch(&request, &state).status
    };
    // The runner reads each of these as a shell action once it is stored.
    for (action, version) in [
        (json!("shell"), json!(1)),
        (json!({ "shell": null }), json!(1)),
        (json!("shell"), json!(1.0)),
    ] {
        assert_eq!(
            post(limited, action.clone(), version.clone()),
            403,
            "{action} {version}"
        );
        assert!(db.schedule("s1").expect("read").is_none());
    }
    assert_eq!(post(limited, json!("agent"), json!(1)), 200);
    assert_eq!(post(&access, json!("shell"), json!(1)), 200);
}

#[test]
fn v1_project_and_thread_mutations_round_trip_and_publish_events() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
    let grant = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange");
    let access = grant["accessToken"].as_str().expect("access").to_owned();
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let state = ServerState::new("owner-gen".to_owned(), json!({}))
        .with_db(db)
        .with_auth(auth);
    let (_id, events) = state.events().subscribe();

    let project = json!({
        "id": "p1",
        "name": "Project One",
        "location": {"kind": "posix", "path": "/tmp/p1"},
        "createdAt": "2026-01-01T00:00:00.000Z"
    });
    let response = api_dispatch(
        &request_with_body(
            "POST",
            "/api/v1/projects",
            &access,
            json!({ "project": project }),
        ),
        &state,
    );
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).expect("project body");
    assert_eq!(body["project"]["id"], json!("p1"), "{body}");
    assert_eq!(body["project"]["name"], json!("Project One"), "{body}");
    let frame = next_event(&events);
    assert_eq!(frame["event"]["type"], json!("project-upserted"), "{frame}");
    assert_eq!(frame["event"]["kind"], json!("project-upserted"), "{frame}");
    assert_eq!(frame["event"]["project"]["id"], json!("p1"), "{frame}");

    let thread = json!({
        "id": "t1",
        "projectId": "p1",
        "title": "Thread One",
        "agentKind": "claude",
        "config": {"model": "m"},
        "status": "inactive",
        "attention": "none",
        "createdAt": "2026-01-01T00:00:00.000Z",
        "updatedAt": "2026-01-01T00:00:00.000Z"
    });
    let response = api_dispatch(
        &request_with_body(
            "POST",
            "/api/v1/threads",
            &access,
            json!({ "thread": thread }),
        ),
        &state,
    );
    assert_eq!(response.status, 200);
    let frame = next_event(&events);
    assert_eq!(frame["event"]["type"], json!("thread-upserted"), "{frame}");
    assert_eq!(
        frame["event"]["thread"]["title"],
        json!("Thread One"),
        "{frame}"
    );

    let response = api_dispatch(
        &request_with_body(
            "PATCH",
            "/api/v1/threads/t1",
            &access,
            json!({
                "title": "Renamed",
                "done": false,
                "starred": true,
                "updatedAt": "2026-01-02T00:00:00.000Z"
            }),
        ),
        &state,
    );
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).expect("thread body");
    assert_eq!(body["thread"]["title"], json!("Renamed"), "{body}");
    assert_eq!(body["thread"]["starred"], json!(1), "{body}");
    let frame = next_event(&events);
    assert_eq!(
        frame["event"]["type"],
        json!("thread-metadata-updated"),
        "{frame}"
    );
    assert_eq!(
        frame["event"]["thread"]["title"],
        json!("Renamed"),
        "{frame}"
    );

    // Reject a mixed invalid patch atomically, without publishing.
    let invalid = api_dispatch(
        &request_with_body(
            "PATCH",
            "/api/v1/threads/t1",
            &access,
            json!({"title":"Rejected","starred":"false"}),
        ),
        &state,
    );
    assert_eq!(invalid.status, 400);
    let rename = api_dispatch(
        &request_with_body(
            "PATCH",
            "/api/v1/threads/t1",
            &access,
            json!({"update":{"title":"Only the title"}}),
        ),
        &state,
    );
    assert_eq!(rename.status, 200);
    let frame = next_event(&events);
    let saved = &frame["event"]["thread"];
    assert_eq!(saved["title"], "Only the title");
    assert_eq!(saved["starred"], 1);
    assert_eq!(saved["updatedAt"], "2026-01-02T00:00:00.000Z");

    let response = api_dispatch(
        &request_with_body("DELETE", "/api/v1/threads/t1", &access, json!({})),
        &state,
    );
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).expect("thread delete body");
    assert_eq!(body["deleted"], json!(true), "{body}");
    let frame = next_event(&events);
    assert_eq!(frame["event"]["type"], json!("thread-deleted"), "{frame}");
    assert_eq!(frame["event"]["threadId"], json!("t1"), "{frame}");

    // A second delete is a no-op: no row, no event, still 200.
    let seq = state.events().current_seq();
    let response = api_dispatch(
        &request_with_body("DELETE", "/api/v1/threads/t1", &access, json!({})),
        &state,
    );
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).expect("thread delete body");
    assert_eq!(body["deleted"], json!(false), "{body}");
    assert_eq!(state.events().current_seq(), seq);

    let response = api_dispatch(
        &request_with_body("DELETE", "/api/v1/projects/p1", &access, json!({})),
        &state,
    );
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).expect("project delete body");
    assert_eq!(body["deleted"], json!(true), "{body}");
    let frame = next_event(&events);
    assert_eq!(frame["event"]["type"], json!("project-deleted"), "{frame}");
    assert_eq!(frame["event"]["projectId"], json!("p1"), "{frame}");

    // Missing ids are refused before any writer dispatch.
    let response = api_dispatch(
        &request_with_body("POST", "/api/v1/projects", &access, json!({"project": {}})),
        &state,
    );
    assert_eq!(response.status, 400);
    let response = api_dispatch(
        &request_with_body(
            "PATCH",
            "/api/v1/threads/t1",
            &access,
            json!({"update": {}}),
        ),
        &state,
    );
    assert_eq!(response.status, 400);
    let response = api_dispatch(
        &request_with_body(
            "PATCH",
            "/api/v1/threads/missing",
            &access,
            json!({"title": "x", "updatedAt": "2026-01-02T00:00:00.000Z"}),
        ),
        &state,
    );
    assert_eq!(response.status, 404);
}

#[test]
fn v1_memory_and_usage_routes_round_trip_and_publish_events() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
    let grant = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange");
    let access = grant["accessToken"].as_str().expect("access").to_owned();
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let state = ServerState::new("owner-gen".to_owned(), json!({}))
        .with_db(db)
        .with_auth(auth);
    let (_id, events) = state.events().subscribe();

    let unauthenticated = Request {
        method: "GET".to_owned(),
        raw_target: "/api/v1/memory/entries".to_owned(),
        path: "/api/v1/memory/entries".to_owned(),
        query: Vec::new(),
        headers: Vec::new(),
        body: hyper::body::Bytes::new(),
    };
    assert_eq!(api_dispatch(&unauthenticated, &state).status, 401);

    let entry = json!({
        "id": "m-old",
        "scope": "global",
        "projectId": null,
        "repoKey": null,
        "category": "fact",
        "summary": "Older entry",
        "body": "old body",
        "confidence": 0.5,
        "polarity": "positive",
        "quote": null,
        "lockedByUser": false,
        "pinned": false,
        "archived": false,
        "usageCount": 0,
        "lastUsedAt": null,
        "createdAt": "2026-01-01T00:00:00.000Z",
        "updatedAt": "2026-01-01T00:00:00.000Z",
        "source": "manual"
    });
    let response = api_dispatch(
        &request_with_body(
            "POST",
            "/api/v1/memory/entries",
            &access,
            json!({ "entry": entry }),
        ),
        &state,
    );
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).expect("entry body");
    assert_eq!(body["entry"]["id"], json!("m-old"), "{body}");
    assert_eq!(body["entry"]["summary"], json!("Older entry"), "{body}");
    let frame = next_event(&events);
    assert_eq!(
        frame["event"]["type"],
        json!("memory-entry-upserted"),
        "{frame}"
    );
    assert_eq!(frame["event"]["entry"]["id"], json!("m-old"), "{frame}");

    // The flat body shape is accepted, and the newer entry sorts first.
    let response = api_dispatch(
        &request_with_body(
            "POST",
            "/api/v1/memory/entries",
            &access,
            json!({
                "id": "m-new",
                "scope": "global",
                "category": "fact",
                "summary": "Newer entry",
                "body": "new body",
                "confidence": 0.9,
                "polarity": "positive",
                "updatedAt": "2026-02-01T00:00:00.000Z",
                "createdAt": "2026-02-01T00:00:00.000Z",
                "source": "manual"
            }),
        ),
        &state,
    );
    assert_eq!(response.status, 200);
    let _ = next_event(&events);
    let response = api_dispatch(
        &v1_request("GET", "/api/v1/memory/entries", &access),
        &state,
    );
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).expect("entries body");
    assert_eq!(body["count"], json!(2), "{body}");
    assert_eq!(body["entries"][0]["id"], json!("m-new"), "{body}");
    assert_eq!(body["entries"][1]["id"], json!("m-old"), "{body}");

    let response = api_dispatch(
        &request_with_body("DELETE", "/api/v1/memory/entries/m-new", &access, json!({})),
        &state,
    );
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).expect("delete body");
    assert_eq!(body["deleted"], json!(true), "{body}");
    let frame = next_event(&events);
    assert_eq!(
        frame["event"]["type"],
        json!("memory-entry-deleted"),
        "{frame}"
    );
    assert_eq!(frame["event"]["entryId"], json!("m-new"), "{frame}");

    // Idempotent delete: no row, no event, still 200.
    let seq = state.events().current_seq();
    let response = api_dispatch(
        &request_with_body("DELETE", "/api/v1/memory/entries/m-new", &access, json!({})),
        &state,
    );
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).expect("delete body");
    assert_eq!(body["deleted"], json!(false), "{body}");
    assert_eq!(state.events().current_seq(), seq);

    let response = api_dispatch(
        &request_with_body(
            "POST",
            "/api/v1/usage/events",
            &access,
            json!({
                "events": [
                    {"ts": 1_700_000_000_000i64, "kind": "turn", "provider": "claude", "value": 1},
                    {"ts": 1_700_000_100_000i64, "kind": "tokens_v2", "provider": "claude", "model": "m", "value": 120}
                ]
            }),
        ),
        &state,
    );
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).expect("usage body");
    assert_eq!(body["count"], json!(2), "{body}");
    let frame = next_event(&events);
    assert_eq!(
        frame["event"]["type"],
        json!("usage-events-appended"),
        "{frame}"
    );
    assert_eq!(frame["event"]["count"], json!(2), "{frame}");

    let response = api_dispatch(
        &request_with_query(
            "GET",
            "/api/v1/usage/summary",
            &access,
            &[("offset", "0"), ("todayIndex", "20000")],
        ),
        &state,
    );
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).expect("summary body");
    assert_eq!(body["offset"], json!(0), "{body}");
    assert_eq!(body["todayIndex"], json!(20000), "{body}");
    assert_eq!(body["coreRollup"]["offset"], json!(0), "{body}");
    assert_eq!(body["coreRollup"]["lastRowId"], json!(2), "{body}");
    assert_eq!(
        body["tokenRollup"]["scanTodayIndex"],
        json!(20000),
        "{body}"
    );

    // Without query params the route derives the current local day.
    let response = api_dispatch(&v1_request("GET", "/api/v1/usage/summary", &access), &state);
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).expect("summary body");
    assert!(
        body["todayIndex"]
            .as_i64()
            .is_some_and(|index| index > 20_000),
        "{body}"
    );

    // Malformed write bodies are refused before the writer dispatch.
    let response = api_dispatch(
        &request_with_body(
            "POST",
            "/api/v1/memory/entries",
            &access,
            json!({"entry": {}}),
        ),
        &state,
    );
    assert_eq!(response.status, 400);
    let body: Value = serde_json::from_slice(&response.body).expect("error body");
    assert_eq!(
        body["error"]["code"],
        json!("invalid_memory_entry"),
        "{body}"
    );
    let response = api_dispatch(
        &request_with_body(
            "POST",
            "/api/v1/usage/events",
            &access,
            json!({"events": "nope"}),
        ),
        &state,
    );
    assert_eq!(response.status, 400);
    let body: Value = serde_json::from_slice(&response.body).expect("error body");
    assert_eq!(
        body["error"]["code"],
        json!("invalid_usage_events"),
        "{body}"
    );
}

#[test]
fn agent_event_ingress_validates_auth_size_schema_and_protocol_then_publishes() {
    let state = ServerState::new("owner-gen".to_owned(), json!({}))
        .with_hook_secret("hook-secret".to_owned());
    let (_id, events) = state.events().subscribe();
    let peer = loopback_peer();
    let valid = json!({
        "protocolVersion": 1,
        "agentKind": "claude",
        "pluginVersion": "1.0.0",
        "threadId": "t1",
        "ts": 1_700_000_000_000u64,
        "intent": "session.turn_started"
    });

    // Disabled ingress answers like an unknown route.
    let disabled = ServerState::new("owner-gen".to_owned(), json!({}));
    let response = agent_event_ingress(
        &ingress_request(Some("hook-secret"), "POST", valid.to_string().into_bytes()),
        peer,
        &disabled,
    );
    assert_eq!(response.status, 404);

    // Loopback only, POST only, and a valid bearer secret.
    let remote_peer: SocketAddr = "192.0.2.10:50123".parse().expect("remote peer");
    let response = agent_event_ingress(
        &ingress_request(Some("hook-secret"), "POST", valid.to_string().into_bytes()),
        remote_peer,
        &state,
    );
    assert_eq!(response.status, 403);
    let response = agent_event_ingress(
        &ingress_request(Some("hook-secret"), "GET", Vec::new()),
        peer,
        &state,
    );
    assert_eq!(response.status, 405);
    for secret in [None, Some("wrong-secret")] {
        let response = agent_event_ingress(
            &ingress_request(secret, "POST", valid.to_string().into_bytes()),
            peer,
            &state,
        );
        assert_eq!(response.status, 401, "secret {secret:?}");
        let body: Value = serde_json::from_slice(&response.body).expect("auth body");
        assert_eq!(body["error"], json!("unauthorized"));
    }

    // Malformed JSON, schema failures, an older protocol, and oversized
    // bodies never reach the bus.
    let response = agent_event_ingress(
        &ingress_request(Some("hook-secret"), "POST", b"{oops".to_vec()),
        peer,
        &state,
    );
    assert_eq!(response.status, 400);
    let body: Value = serde_json::from_slice(&response.body).expect("json body");
    assert_eq!(body["error"], json!("invalid_json"));

    let unroutable = json!({
        "protocolVersion": 1,
        "agentKind": "claude",
        "pluginVersion": "1.0.0",
        "ts": 1,
        "intent": "session.turn_started"
    });
    let response = agent_event_ingress(
        &ingress_request(
            Some("hook-secret"),
            "POST",
            unroutable.to_string().into_bytes(),
        ),
        peer,
        &state,
    );
    assert_eq!(response.status, 400);
    let body: Value = serde_json::from_slice(&response.body).expect("schema body");
    assert_eq!(body["error"], json!("invalid_envelope"));
    assert!(
        body["issues"]
            .as_array()
            .expect("issues")
            .iter()
            .any(|issue| issue
                .as_str()
                .is_some_and(|text| text.contains("threadId or sessionId"))),
        "{body}"
    );

    let mut legacy = valid.clone();
    legacy["protocolVersion"] = json!(0);
    let response = agent_event_ingress(
        &ingress_request(Some("hook-secret"), "POST", legacy.to_string().into_bytes()),
        peer,
        &state,
    );
    assert_eq!(response.status, 426);
    let body: Value = serde_json::from_slice(&response.body).expect("protocol body");
    assert_eq!(body["error"], json!("upgrade_required"));
    assert_eq!(body["supportedProtocol"], json!(1));
    assert_eq!(body["minProtocol"], json!(1));

    let oversized = vec![b'x'; poracode_supervisor::hook_coordinator::MAX_BODY_BYTES + 1];
    let response = agent_event_ingress(
        &ingress_request(Some("hook-secret"), "POST", oversized),
        peer,
        &state,
    );
    assert_eq!(response.status, 413);
    let body: Value = serde_json::from_slice(&response.body).expect("size body");
    assert_eq!(body["error"], json!("payload_too_large"));
    assert_eq!(state.events().current_seq(), 0);

    // A valid in-window envelope is accepted and published exactly once,
    // carrying the coordinator's normalized transition.
    let response = agent_event_ingress(
        &ingress_request(Some("hook-secret"), "POST", valid.to_string().into_bytes()),
        peer,
        &state,
    );
    assert_eq!(response.status, 202);
    let body: Value = serde_json::from_slice(&response.body).expect("accept body");
    assert_eq!(body["ok"], json!(true));
    assert_eq!(state.events().current_seq(), 1);
    let frame = next_event(&events);
    assert_eq!(frame["event"]["type"], json!("agent-event"), "{frame}");
    assert_eq!(frame["event"]["event"]["threadId"], json!("t1"), "{frame}");
    assert_eq!(
        frame["event"]["event"]["intent"],
        json!("session.turn_started"),
        "{frame}"
    );
    assert_eq!(frame["event"]["status"], json!("working"), "{frame}");
    assert_eq!(frame["event"]["attention"], json!("working"), "{frame}");

    // `sessionId` alone satisfies routing, and the normalized transition
    // follows the intent table (`turn_finished` -> idle/none).
    let session_only = json!({
        "protocolVersion": 1,
        "agentKind": "codex",
        "pluginVersion": "1.0.0",
        "sessionId": "s1",
        "ts": 2,
        "intent": "session.turn_finished"
    });
    let response = agent_event_ingress(
        &ingress_request(
            Some("hook-secret"),
            "POST",
            session_only.to_string().into_bytes(),
        ),
        peer,
        &state,
    );
    assert_eq!(response.status, 202);
    assert_eq!(state.events().current_seq(), 2);
    let frame = next_event(&events);
    assert_eq!(frame["event"]["status"], json!("idle"), "{frame}");
    assert_eq!(frame["event"]["attention"], json!("none"), "{frame}");

    // A newer protocol is accepted with a downgraded 200 acknowledgement
    // and still applies its transition.
    let mut future = session_only.clone();
    future["protocolVersion"] = json!(2);
    future["intent"] = json!("session.needs_approval");
    let response = agent_event_ingress(
        &ingress_request(Some("hook-secret"), "POST", future.to_string().into_bytes()),
        peer,
        &state,
    );
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).expect("downgraded body");
    assert_eq!(body["ok"], json!(true));
    assert_eq!(body["downgraded"], json!(true));
    assert_eq!(body["supportedProtocol"], json!(1));
    assert_eq!(state.events().current_seq(), 3);
    let frame = next_event(&events);
    assert_eq!(frame["event"]["status"], json!("needs_approval"), "{frame}");
    assert_eq!(
        frame["event"]["attention"],
        json!("needs_approval"),
        "{frame}"
    );

    // `session.started` is bookkeeping: it is acknowledged and published
    // without a status/attention transition.
    let mut started = valid.clone();
    started["intent"] = json!("session.started");
    let response = agent_event_ingress(
        &ingress_request(
            Some("hook-secret"),
            "POST",
            started.to_string().into_bytes(),
        ),
        peer,
        &state,
    );
    assert_eq!(response.status, 202);
    assert_eq!(state.events().current_seq(), 4);
    let frame = next_event(&events);
    assert_eq!(
        frame["event"]["event"]["intent"],
        json!("session.started"),
        "{frame}"
    );
    assert!(frame["event"].get("status").is_none(), "{frame}");
    assert!(frame["event"].get("attention").is_none(), "{frame}");
}

fn ws_request(ticket: &str, omit: &[&str]) -> Request {
    let headers = [
        ("upgrade", "websocket"),
        ("connection", "Upgrade"),
        ("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ=="),
        ("sec-websocket-version", "13"),
    ];
    let head_lines: Vec<String> = headers
        .iter()
        .filter(|(name, _)| !omit.contains(name))
        .map(|(name, value)| format!("{}: {value}", name.to_ascii_lowercase()))
        .collect::<Vec<_>>()
        .into_iter()
        .map(|line| {
            // Canonical capitalization for the handshake headers.
            line.replace("upgrade:", "Upgrade:")
                .replace("connection:", "Connection:")
                .replace("sec-websocket-key:", "Sec-WebSocket-Key:")
                .replace("sec-websocket-version:", "Sec-WebSocket-Version:")
        })
        .collect();
    let head = format!(
        "GET /ws?ticket={ticket} HTTP/1.1\r\nHost: localhost\r\n{}\r\n\r\n",
        head_lines.join("\r\n")
    );
    parse_request(head.as_bytes(), Vec::new())
}

fn dispatch_ws(state: &ServerState, request: &Request) -> Dispatch {
    ws_dispatch(request, loopback_peer(), state)
}

fn dispatch_line(line: &str, peer: SocketAddr) -> Response {
    let head = format!("{line}\r\nHost: localhost\r\n\r\n");
    let request = parse_request(head.as_bytes(), Vec::new());
    match dispatch(&request, peer, &state()) {
        Dispatch::Respond(response) => response,
        _ => Response::error(500, "unexpected_upgrade"),
    }
}

fn body_text(response: &Response) -> String {
    String::from_utf8_lossy(&response.body).into_owned()
}

fn error_code(response: &Response) -> String {
    let body: Value = serde_json::from_slice(&response.body).expect("error JSON");
    assert!(body["error"].is_object(), "{body}");
    body["error"]["code"]
        .as_str()
        .expect("error code")
        .to_owned()
}

#[test]
fn metrics_is_loopback_only() {
    let remote = SocketAddr::from(([192, 0, 2, 1], 4242));
    let response = dispatch_line("GET /metrics HTTP/1.1", remote);
    assert_eq!(response.status, 403);
    assert_eq!(error_code(&response), "metrics_loopback_only");
    let body: Value = serde_json::from_slice(&response.body).expect("error JSON");
    assert!(
        body["error"]["message"]
            .as_str()
            .is_some_and(|message| !message.is_empty()),
        "{body}"
    );
}

#[test]
fn metrics_serves_loopback_peers() {
    let loopback = SocketAddr::from(([127, 0, 0, 1], 4242));
    let response = dispatch_line("GET /metrics HTTP/1.1", loopback);
    assert_eq!(response.status, 200);
    let body = body_text(&response);
    assert!(body.contains("\"ok\":true"), "{body}");
    assert!(body.contains("\"ownerGeneration\":\"owner-gen\""), "{body}");
    assert!(body.contains("\"uptimeMs\":"), "{body}");
    assert!(body.contains("\"requestsTotal\":"), "{body}");
    assert!(body.contains("\"schemaVersion\":"), "{body}");
    assert!(body.contains("\"websocketConnections\":"), "{body}");
}

#[test]
fn healthz_is_public_and_unknown_routes_are_404() {
    let remote = SocketAddr::from(([192, 0, 2, 1], 4242));
    let response = dispatch_line("GET /healthz HTTP/1.1", remote);
    assert_eq!(response.status, 200);
    assert_eq!(body_text(&response), json!({ "ok": true }).to_string());

    let response = dispatch_line("GET /nope HTTP/1.1", remote);
    assert_eq!(response.status, 404);
    assert_eq!(error_code(&response), "not_found");
    assert_eq!(
        body_text(&response),
        json!({ "error": { "code": "not_found", "message": "Not found." } }).to_string()
    );
}

#[test]
fn unauthenticated_api_is_401() {
    // No auth store attached: the API surface refuses closed.
    let loopback = SocketAddr::from(([127, 0, 0, 1], 4242));
    let response = dispatch_line("GET /api/projects HTTP/1.1", loopback);
    assert_eq!(response.status, 503);
}

#[test]
fn supervisor_rpc_requires_operate_auth_and_a_configured_bridge() {
    let (_dir, state, _auth, access) = state_with_auth();
    let authorized = |body: &str| {
        let head = format!(
            "POST /api/v1/supervisor/rpc HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {access}\r\nContent-Length: {}\r\n\r\n",
            body.len()
        );
        parse_request(head.as_bytes(), body.as_bytes().to_vec())
    };

    // Without a configured bridge the authenticated route is 503.
    let request = authorized(r#"{"method":"getResourceAdmissionStatus"}"#);
    let response = api_dispatch(&request, &state);
    assert_eq!(response.status, 503);
    assert_eq!(error_code(&response), "supervisor_bridge_not_configured");

    // A malformed method is refused before the bridge lookup.
    let request = authorized(r#"{"method":""}"#);
    let response = api_dispatch(&request, &state);
    assert_eq!(response.status, 400);
    assert_eq!(error_code(&response), "invalid_request");

    // No bearer: the same 401 as every other /api/* route.
    let request = parse_request(
        b"POST /api/v1/supervisor/rpc HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n\r\n{}",
        b"{}".to_vec(),
    );
    let response = api_dispatch(&request, &state);
    assert_eq!(response.status, 401);
    assert_eq!(error_code(&response), "invalid_access_token");
}

#[test]
fn supervisor_rpc_refuses_a_token_without_every_operator_scope() {
    let (_dir, state, auth, _access) = state_with_auth();
    let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
    let scopes = ["session:read".to_owned(), "session:operate".to_owned()];
    let grant = auth
        .exchange_pairing(&pairing, Some(&scopes), None)
        .expect("exchange");
    let access = grant["accessToken"].as_str().expect("access");
    let request = request_with_body(
        "POST",
        "/api/v1/supervisor/rpc",
        access,
        json!({ "method": "gitPush" }),
    );
    assert_eq!(api_dispatch(&request, &state).status, 403);
}

#[test]
fn the_project_list_never_carries_mcp_server_secrets() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
    let grant = auth
        .exchange_pairing(&pairing, Some(&["session:read".to_owned()]), None)
        .expect("exchange");
    let access = grant["accessToken"].as_str().expect("access");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let state = ServerState::new("owner-gen".to_owned(), json!({}))
        .with_db(Arc::clone(&db))
        .with_auth(auth);
    let project = json!({
        "id": "p1", "name": "P", "createdAt": "2026-01-01T00:00:00.000Z",
        "location": { "kind": "posix", "path": "/tmp/p" },
        "mcpServers": [{
            "id": "m1", "name": "m1", "enabled": true,
            "transport": { "type": "stdio", "command": "x", "env": { "K": "fixture-secret" } },
        }],
    });
    db.upsert_project(&project, 0, &state.events)
        .expect("project");
    let stored = db.projects().expect("rows").to_string();
    assert!(stored.contains("fixture-secret"), "the fixture is stored");

    let response = api_dispatch(&v1_request("GET", "/api/projects", access), &state);
    assert_eq!(response.status, 200);
    let body = body_text(&response);
    assert!(body.contains("\"p1\""), "{body}");
    assert!(!body.contains("fixture-secret"), "{body}");
}

#[test]
fn percent_decoding_handles_traversal_segments() {
    assert_eq!(
        percent_decode("/%2e%2e/secret", false),
        Some("/../secret".to_owned())
    );
    assert_eq!(percent_decode("/a+b", true), Some("/a b".to_owned()));
    assert_eq!(percent_decode("/a+b", false), Some("/a+b".to_owned()));
    assert_eq!(percent_decode("/%zz", false), None);
}

#[test]
fn plain_loopback_sockets_use_the_public_snapshot_stream_even_for_operators() {
    let (_dir, state, auth, access) = state_with_auth();
    for (local, origin, expected) in [
        (false, false, false),
        (true, false, true),
        (true, true, false),
    ] {
        let (ticket, _) = auth
            .issue_ws_ticket(&access)
            .expect("issue WebSocket ticket");
        let mut request = ws_request(&ticket, &[]);
        if local {
            request
                .headers
                .push(("x-poracode-local-events".into(), "v1".into()));
        }
        if origin {
            request
                .headers
                .push(("origin".into(), "http://localhost".into()));
        }
        let Dispatch::Upgrade { options, .. } = dispatch_ws(&state, &request) else {
            panic!("upgrade");
        };
        assert_eq!(options.local_admin, expected);
    }
}

#[test]
fn relay_upgrade_accepts_only_the_declared_version_and_uuid_v4() {
    let (_dir, state, auth, access) = state_with_auth();
    let nonce = "00000000-0000-4000-8000-000000000001";
    for (param, expected) in [
        (format!("v1.{nonce}"), Some(nonce)),
        (format!("v2.{nonce}"), None),
        ("v1.invalid".into(), None),
        ("v1.00000000-0000-1000-8000-000000000001".into(), None),
    ] {
        let (ticket, _) = auth
            .issue_ws_ticket(&access)
            .expect("issue WebSocket ticket");
        let mut request = ws_request(&ticket, &[]);
        request.query.push(("crossHostReadRelay".into(), param));
        let Dispatch::Upgrade { options, .. } = dispatch_ws(&state, &request) else {
            panic!("upgrade")
        };
        assert_eq!(options.relay_nonce.as_deref(), expected);
        assert!(!options.local_admin);
    }
}

#[test]
fn relayed_upgrade_requires_the_host_hop_and_a_single_use_remote_ticket() {
    let (_dir, state, auth, access) = state_with_auth();
    let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");
    let mut request = ws_request(&ticket, &[]);
    request.query.push(("desktopInternal".into(), "1".into()));
    request.query.push(("lastDesktopSeq".into(), "30".into()));
    request
        .headers
        .push(("x-poracode-relay-request".into(), "forged".into()));
    assert!(
        matches!(dispatch_ws(&state, &request), Dispatch::Respond(response) if response.status == 403)
    );
    request.headers.pop();
    request
        .headers
        .push(("x-poracode-relay-request".into(), state.relay_hop.clone()));
    assert!(
        matches!(dispatch_ws(&state, &request), Dispatch::Upgrade { options, last_desktop_seq: None, .. } if !options.desktop_internal)
    );
    assert!(
        matches!(dispatch_ws(&state, &request), Dispatch::Respond(response) if response.status == 401)
    );
}

#[test]
fn ws_validation_precedes_ticket_consumption() {
    let (_dir, state, auth, access) = state_with_auth();
    let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");

    // Missing Sec-WebSocket-Key: 400, and the ticket must survive.
    let malformed = ws_request(&ticket, &["sec-websocket-key"]);
    match dispatch_ws(&state, &malformed) {
        Dispatch::Respond(response) => {
            assert_eq!(response.status, 400);
            assert_eq!(error_code(&response), "missing_websocket_key");
        }
        _ => panic!("malformed upgrade must not upgrade"),
    }
    // The same ticket still works with a well-formed request.
    let well_formed = ws_request(&ticket, &[]);
    match dispatch_ws(&state, &well_formed) {
        Dispatch::Upgrade { key, .. } => assert_eq!(key, "dGhlIHNhbXBsZSBub25jZQ=="),
        Dispatch::Respond(response) => {
            panic!(
                "expected upgrade, got {} {}",
                response.status,
                body_text(&response)
            );
        }
        _ => panic!("expected /ws upgrade variant"),
    }
    // And it is now consumed (single-use).
    let replay = ws_request(&ticket, &[]);
    match dispatch_ws(&state, &replay) {
        Dispatch::Respond(response) => assert_eq!(response.status, 401),
        _ => panic!("replayed ticket must not upgrade"),
    }
}

#[test]
fn ws_missing_upgrade_headers_are_400() {
    let (_dir, state, _, access) = state_with_auth();
    let ticket = {
        let auth = state.auth.clone().expect("auth attached");
        auth.issue_ws_ticket(&access).expect("ticket").0
    };
    for omit in [
        &["upgrade"][..],
        &["connection"][..],
        &["sec-websocket-version"][..],
    ] {
        let request = ws_request(&ticket, omit);
        match dispatch_ws(&state, &request) {
            Dispatch::Respond(response) => assert_eq!(response.status, 400, "{omit:?}"),
            _ => panic!("missing {omit:?} header must not upgrade"),
        }
    }
}

#[test]
fn ws_at_capacity_refuses_503_without_consuming_ticket() {
    let (_dir, state, auth, access) = state_with_auth();
    let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");
    state.ws_active.store(MAX_WS_HANDLERS, Ordering::SeqCst);
    let full = ws_request(&ticket, &[]);
    match dispatch_ws(&state, &full) {
        Dispatch::Respond(response) => {
            assert_eq!(response.status, 503);
            assert_eq!(error_code(&response), "ws_capacity");
        }
        _ => panic!("at-capacity upgrade must be refused"),
    }
    // Ticket survived: dropping back under the cap lets it upgrade.
    state.ws_active.store(0, Ordering::SeqCst);
    match dispatch_ws(&state, &full) {
        Dispatch::Upgrade { .. } => {}
        Dispatch::Respond(response) => {
            panic!(
                "expected upgrade under cap, got {} {}",
                response.status,
                body_text(&response)
            );
        }
        _ => panic!("expected /ws upgrade variant"),
    }
}

#[test]
fn ws_capacity_is_reserved_atomically_and_released_on_drop() {
    let (_dir, state, auth, access) = state_with_auth();
    let mut upgrades = Vec::new();
    for _ in 0..MAX_WS_HANDLERS {
        let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");
        let request = ws_request(&ticket, &[]);
        match dispatch_ws(&state, &request) {
            Dispatch::Upgrade { reservation, .. } => upgrades.push(reservation),
            Dispatch::Respond(response) => {
                panic!(
                    "expected upgrade, got {} {}",
                    response.status,
                    body_text(&response)
                );
            }
            _ => panic!("expected /ws upgrade variant"),
        }
    }
    assert_eq!(state.ws_active(), MAX_WS_HANDLERS);
    let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");
    let extra = ws_request(&ticket, &[]);
    match dispatch_ws(&state, &extra) {
        Dispatch::Respond(response) => {
            assert_eq!(response.status, 503);
            assert_eq!(error_code(&response), "ws_capacity");
        }
        _ => panic!("over-cap upgrade must be refused"),
    }
    // The refused attempt did not consume its ticket: releasing one slot
    // lets the same request upgrade.
    drop(upgrades.pop());
    assert_eq!(state.ws_active(), MAX_WS_HANDLERS - 1);
    match dispatch_ws(&state, &extra) {
        Dispatch::Upgrade { .. } => {}
        Dispatch::Respond(response) => {
            panic!(
                "expected upgrade after release, got {} {}",
                response.status,
                body_text(&response)
            );
        }
        _ => panic!("expected /ws upgrade variant"),
    }
}

#[test]
fn ws_bearer_without_ticket_is_rejected() {
    let (_dir, state, _, access) = state_with_auth();
    let head = format!(
        "GET /ws HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {access}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    let request = parse_request(head.as_bytes(), Vec::new());
    match dispatch_ws(&state, &request) {
        Dispatch::Respond(response) => {
            assert_eq!(response.status, 401);
            assert_eq!(error_code(&response), "invalid_websocket_ticket");
        }
        _ => panic!("bearer token alone must not authorize /ws upgrade"),
    }
}

#[test]
fn ws_revoked_session_invalidates_ticket_and_sets_ws_revocation_latch() {
    let (_dir, state, auth, access) = state_with_auth();
    let session_id = auth
        .authenticate(&access, &["session:read"])
        .expect("session")
        .session_id;
    let (live_ticket, _) = auth.issue_ws_ticket(&access).expect("live ticket");
    let (pending_ticket, _) = auth.issue_ws_ticket(&access).expect("pending ticket");

    let revocation = match dispatch_ws(&state, &ws_request(&live_ticket, &[])) {
        Dispatch::Upgrade { revocation, .. } => revocation,
        Dispatch::Respond(response) => {
            panic!(
                "expected upgrade, got {} {}",
                response.status,
                body_text(&response)
            );
        }
        _ => panic!("expected /ws upgrade variant"),
    };
    assert!(!revocation.is_revoked());

    let revoke_req = v1_request(
        "DELETE",
        &format!("/api/v1/auth/sessions/{session_id}"),
        &access,
    );
    let revoke_res = api_dispatch(&revoke_req, &state);
    assert_eq!(revoke_res.status, 200);
    assert!(revocation.is_revoked());

    match dispatch_ws(&state, &ws_request(&pending_ticket, &[])) {
        Dispatch::Respond(response) => {
            assert_eq!(response.status, 401);
            assert_eq!(error_code(&response), "invalid_websocket_ticket");
        }
        _ => panic!("revoked session ticket must not upgrade"),
    }
}

/// Read one request from a loopback peer that writes `data` and (optionally)
/// half-closes so EOF is observable.
fn read_from_peer(data: &[u8], deadline: Duration, shutdown_write: bool) -> HeadRead {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    let mut client = std::net::TcpStream::connect(addr).expect("connect");
    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().expect("accept");
        read_request_head(&mut Connection::from(stream), deadline, None, &|_| Ok(()))
    });
    let sent = client.write_all(data);
    if shutdown_write {
        client
            .shutdown(std::net::Shutdown::Write)
            .expect("shutdown write");
    }
    let result = server.join().expect("reader thread");
    // A reader that refuses a request leaves the rest unread, and closing such a
    // socket resets it. The peer may then fail to write what nobody reads.
    if !matches!(result, HeadRead::Oversized | HeadRead::BodyTooLarge) {
        sent.expect("write request");
    }
    drop(client);
    result
}

#[test]
fn oversized_head_is_oversized_not_dispatched() {
    let oversized = "x".repeat(MAX_HEAD_BYTES + 16);
    match read_from_peer(oversized.as_bytes(), Duration::from_secs(5), false) {
        HeadRead::Oversized => {}
        _ => assert!(false, "oversized head must not be dispatched"),
    }
}

#[test]
fn dropping_an_unstarted_http_worker_releases_its_permit() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let slots = Arc::new(HandlerSlots::new(&listener).expect("slots"));
    let shutdown = AtomicBool::new(false);
    let permit = slots.acquire(&shutdown).expect("available capacity");
    let worker = move || drop(permit);
    assert_eq!(*slots.active.lock().expect("active"), 1);
    drop(worker);
    assert_eq!(*slots.active.lock().expect("active"), 0);
    shutdown.store(true, Ordering::Release);
    assert!(slots.acquire(&shutdown).is_none());
}

#[test]
fn bounded_catalog_responses_reuse_only_fully_buffered_json() {
    use crate::http_v3::session::map_catalog_read_result;

    let shell = json!({"jsonPrefix": "{\"projects\":[]", "contentHash": "abc"});
    for result in [
        map_catalog_read_result(shell.clone(), true, None),
        map_catalog_read_result(shell, true, Some("\"abc\"")),
        map_catalog_read_result(json!("{\"projects\":[]}"), false, None),
    ] {
        let mut response = Response::from(result);
        assert_eq!(response.content_length, Some(response.body.len()));
        assert!(response.reusable_body());
        response.content_length = Some(response.body.len() + 1);
        assert!(!response.reusable_body());
    }
    assert!(!Response::attachment("image/png", vec![0]).reusable_body());
}

#[test]
fn a_refused_request_is_answered_even_when_its_body_is_still_arriving() {
    let state = ServerState::new("refusal-test".to_owned(), json!({"ok": true}));
    let server = HttpServer::bind("127.0.0.1", 0, state).expect("bind");
    let addr = server.local_addr().expect("address");
    let shutdown = Arc::new(AtomicBool::new(false));
    let signal = Arc::new(crate::shutdown::ShutdownSignal::new());
    let (stop, wake) = (Arc::clone(&shutdown), Arc::clone(&signal));
    let worker = std::thread::spawn(move || server.serve_with_signal(&stop, &wake));

    let body = vec![b'x'; 4 * MAX_BODY_BYTES];
    let mut client = TcpStream::connect(addr).expect("connect");
    client
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("timeout");
    write!(
        client,
        "POST /api HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n",
        body.len()
    )
    .expect("send head");
    client.write_all(&body).expect("send the whole body");
    let mut answer = String::new();
    client.read_to_string(&mut answer).expect("read the answer");
    assert!(answer.starts_with("HTTP/1.1 413"), "{answer}");
    assert!(answer.contains("request_body_too_large"), "{answer}");

    shutdown.store(true, Ordering::Release);
    signal.trigger();
    worker.join().expect("server stops");
}

#[test]
fn shutdown_closes_partial_requests_and_idle_keepalive() {
    let state = ServerState::new("shutdown-test".to_owned(), json!({"ok": true}));
    let server = HttpServer::bind("127.0.0.1", 0, state).expect("bind");
    let addr = server.local_addr().expect("address");
    let shutdown = Arc::new(AtomicBool::new(false));
    let signal = Arc::new(crate::shutdown::ShutdownSignal::new());
    let server_shutdown = Arc::clone(&shutdown);
    let server_signal = Arc::clone(&signal);
    let worker = std::thread::spawn(move || {
        server.serve_with_signal(&server_shutdown, &server_signal);
    });

    let mut partial = TcpStream::connect(addr).expect("connect partial");
    partial
        .write_all(b"POST /api HTTP/1.1\r\nHost: localhost\r\nContent-Length: 32\r\n\r\nshort")
        .expect("send partial body");
    let mut idle = TcpStream::connect(addr).expect("connect idle");
    idle.set_read_timeout(Some(Duration::from_secs(3)))
        .expect("timeout");
    idle.write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .expect("send health request");
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        idle.read_exact(&mut byte).expect("response head");
        head.push(byte[0]);
    }
    let head = String::from_utf8(head).expect("response UTF-8");
    assert!(head.starts_with("HTTP/1.1 200"));
    assert!(
        head.to_ascii_lowercase()
            .contains("connection: keep-alive\r\n")
    );
    let mut body = [0; 11];
    idle.read_exact(&mut body).expect("health body");
    assert_eq!(&body, b"{\"ok\":true}");

    shutdown.store(true, Ordering::Release);
    signal.trigger();
    for stream in [&mut partial, &mut idle] {
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .expect("timeout");
        let mut byte = [0];
        match stream.read(&mut byte) {
            Ok(0) => {}
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted
                ) => {}
            result => panic!("connection must close promptly on shutdown: {result:?}"),
        }
    }
    worker.join().expect("server shutdown");
}

#[test]
fn truncated_head_or_body_is_incomplete() {
    let partial_head = b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n";
    assert!(
        matches!(
            read_from_peer(partial_head, Duration::from_secs(2), true),
            HeadRead::Incomplete
        ),
        "partial head must not dispatch"
    );
    let truncated_body = b"POST /oauth/token HTTP/1.1\r\nContent-Length: 32\r\n\r\nshort";
    assert!(
        matches!(
            read_from_peer(truncated_body, Duration::from_secs(2), true),
            HeadRead::Incomplete
        ),
        "truncated body must not dispatch"
    );
}

#[test]
fn malformed_head_is_rejected() {
    assert!(matches!(
        read_from_peer(b"garbage\r\n\r\n", Duration::from_secs(2), true),
        HeadRead::Malformed
    ));
    let bad_length = b"POST /oauth/token HTTP/1.1\r\nContent-Length: nope\r\n\r\n";
    assert!(matches!(
        read_from_peer(bad_length, Duration::from_secs(2), true),
        HeadRead::Malformed
    ));
}

#[test]
fn ambiguous_request_framing_is_rejected_before_dispatch() {
    for head in [
        "POST / HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n",
        "POST / HTTP/1.1\r\nContent-Length: 1\r\nContent-Length: 1\r\n\r\n",
        "POST / HTTP/1.1\r\nContent-Length: 1, 2\r\n\r\n",
        "POST / HTTP/1.1\r\nContent-Length: +1\r\n\r\n",
        "GET / HTTP/1.1\r\nHost: one\r\nHost: two\r\n\r\n",
        "GET / HTTP/1.1\r\nHost : localhost\r\n\r\n",
        "GET / HTTP/1.1\r\nHost: localhost\r\n folded\r\n\r\n",
        "GET / HTTP/1.1\r\nHost: localhost\nInjected: value\r\n\r\n",
    ] {
        assert!(
            matches!(
                read_from_peer(head.as_bytes(), Duration::from_secs(2), false),
                HeadRead::Malformed
            ),
            "{head:?}"
        );
    }
}

#[test]
fn reuse_requires_http11_origin_form_and_safe_connection_headers() {
    for head in [
        "GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n",
        "POST /api HTTP/1.1\r\nHost: [::1]:8080\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\n",
    ] {
        assert!(
            matches!(request_framing(head.as_bytes()), Some((_, true))),
            "{head:?}"
        );
    }
    for head in [
        "GET / HTTP/1.0\r\nHost: localhost\r\n\r\n",
        "GET / HTTP/1.1\r\n\r\n",
        "GET http://localhost/ HTTP/1.1\r\nHost: localhost\r\n\r\n",
        "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive, close\r\n\r\n",
        "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
        "GET / HTTP/1.1\r\nHost: localhost:bad\r\n\r\n",
        "GET / HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n",
    ] {
        assert!(
            !matches!(request_framing(head.as_bytes()), Some((_, true))),
            "{head:?}"
        );
    }
}

#[test]
fn oversized_body_is_rejected_before_reading_it() {
    let head = format!(
        "POST /oauth/token HTTP/1.1\r\nContent-Length: {}\r\n\r\n",
        MAX_BODY_BYTES + 1
    );
    assert!(matches!(
        read_from_peer(head.as_bytes(), Duration::from_secs(2), false),
        HeadRead::BodyTooLarge
    ));
}

#[test]
fn memory_sync_accepts_a_full_snapshot_larger_than_an_ordinary_request() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("pairing");
    let grant = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange");
    let access = grant["accessToken"].as_str().expect("token");
    let state = state().with_auth(auth);
    db.update_shared_settings(
        &json!({"memory":{"enabled":true,"syncEnabled":true}}),
        None,
        state.events(),
    )
    .expect("enable sync");
    let state = state.with_db(db);
    let now = "2026-01-01T00:00:00.000Z";
    let entries: Vec<_> = (0..354)
        .map(|i| {
            json!({
                "id": format!("entry-{i}"), "scope":"global", "projectId":null, "repoKey":null,
                "category":"reference", "summary":format!("Note {i}"), "body":"界".repeat(1024),
                "confidence":1.0, "polarity":"fact", "quote":null, "lockedByUser":false,
                "pinned":false, "archived":false, "usageCount":0, "lastUsedAt":null,
                "createdAt":now, "updatedAt":now, "source":"user"
            })
        })
        .collect();
    let snapshot = json!({"entries":entries,"tombstones":[
        {"id":"removed","scope":"global","projectId":null,"repoKey":null,"deletedAt":now}
    ]});
    let body = snapshot.to_string();
    assert!(body.len() > MAX_BODY_BYTES);
    let request = format!(
        "POST /api/memory/sync HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {access}\r\nx-poracode-protocol-version: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        crate::REMOTE_PROTOCOL_VERSION,
        body.len()
    );
    let HeadRead::Complete(head, body, ..) =
        read_from_peer(request.as_bytes(), Duration::from_secs(10), false)
    else {
        panic!("memory sync snapshot rejected before dispatch");
    };
    assert!(admit_large_body(&head, &state).is_ok());
    let request = parse_request(&head, body);
    // An intermediate request can be retried after losing its acknowledgement.
    let mut batch = request_with_body(
        "POST",
        "/api/memory/sync",
        access,
        json!({
            "entries": [], "tombstones": [
                {"id":"earlier","scope":"global","projectId":null,"repoKey":null,"deletedAt":now}
            ]
        }),
    );
    batch.headers.push((
        "x-poracode-protocol-version".into(),
        crate::REMOTE_PROTOCOL_VERSION.to_string(),
    ));
    batch
        .headers
        .push(("prefer".into(), "return=minimal".into()));
    for _ in 0..2 {
        let response = api_dispatch(&batch, &state);
        assert_eq!(response.status, 200, "{}", body_text(&response));
        let receipt: Value = serde_json::from_slice(&response.body).expect("receipt");
        assert_eq!(
            receipt,
            json!({"synced":true,"state":{"entries":[],"tombstones":[]}})
        );
    }
    let response = api_dispatch(&request, &state);
    assert_eq!(response.status, 200, "{}", body_text(&response));
    let result: Value = serde_json::from_slice(&response.body).expect("sync response");
    assert_eq!(result["synced"], true);
    let synced = result["state"]["entries"].as_array().expect("entries");
    assert_eq!(synced.len(), entries.len());
    assert!(
        synced
            .iter()
            .all(|entry| entry["body"] == entries[0]["body"])
    );
    let deleted = result["state"]["tombstones"].as_array().expect("deletions");
    assert_eq!(deleted.len(), 2);
    assert!(deleted.contains(&snapshot["tombstones"][0]));
    assert!(deleted.iter().any(|row| row["id"] == "earlier"));
}

#[test]
fn large_json_writes_are_limited_to_settings_and_memory_sync() {
    let read = |line: &str, length: usize| {
        let mut request =
            format!("{line} HTTP/1.1\r\nContent-Length: {length}\r\n\r\n").into_bytes();
        if length <= 2 * MAX_BODY_BYTES {
            request.resize(request.len() + length, b'x');
        }
        read_from_peer(&request, Duration::from_secs(10), false)
    };
    let large = 2 * MAX_BODY_BYTES;
    assert!(matches!(
        read("POST /api/settings", large),
        HeadRead::Complete(_, body, ..) if body.len() == large
    ));
    for (line, length) in [
        ("POST /api/settings", 16 * MAX_BODY_BYTES + 1),
        ("GET /api/settings", MAX_BODY_BYTES + 1),
        ("POST /api/settings/mcp-servers", MAX_BODY_BYTES + 1),
        ("POST /api/memory/sync", 16 * MAX_BODY_BYTES + 1),
        ("GET /api/memory/sync", MAX_BODY_BYTES + 1),
        ("POST /api/memory/catalog", MAX_BODY_BYTES + 1),
        ("POST /api/memory/sync/other", MAX_BODY_BYTES + 1),
    ] {
        assert!(
            matches!(read(line, length), HeadRead::BodyTooLarge),
            "{line}"
        );
    }
}

#[test]
fn a_proxied_upload_gets_the_childs_cap_after_the_parent_is_authenticated() {
    let limit = |path: &str| large_body_limit(format!("POST {path} HTTP/1.1\r\n\r\n").as_bytes());
    let proxy = "/api/environments/env-1/proxy";
    for path in [
        "/api/files/attachment?threadId=t",
        "/api/files/attachment-uploads/u1/chunk",
        "/api/thread-transfers/x1/package",
    ] {
        assert_eq!(
            limit(&format!("{proxy}{path}")),
            Some(crate::attachments::MAX_UPLOAD_BODY_BYTES),
            "{path}"
        );
    }
    assert_eq!(
        limit(&format!("{proxy}/api/settings")),
        Some(crate::settings_authority::MAX_SETTINGS_TRANSACTION_BYTES)
    );
    assert_eq!(
        limit(&format!("{proxy}/api/memory/sync")),
        Some(MAX_MEMORY_SYNC_BODY_BYTES)
    );
    assert_eq!(limit(&format!("{proxy}/api/git/call")), None);
    assert_eq!(limit(&format!("{proxy}/../api/files/attachment")), None);

    let (_dir, state, auth, access) = state_with_auth();
    let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
    let reader = auth
        .exchange_pairing(&pairing, Some(&["session:read".to_owned()]), None)
        .expect("exchange");
    let reader = reader["accessToken"].as_str().expect("access");
    let answer = |headers: &str| {
        let head = format!(
            "POST {proxy}/api/files/attachment HTTP/1.1\r\nHost: localhost\r\n{headers}Content-Length: {}\r\n\r\n",
            2 * MAX_BODY_BYTES
        );
        admit_large_body(head.as_bytes(), &state).map_err(|response| response.status)
    };
    assert_eq!(answer(""), Err(401));
    // The child's bearer does not admit a body on the parent.
    assert_eq!(
        answer(&format!("Authorization: Bearer {access}\r\n")),
        Err(401)
    );
    assert_eq!(
        answer(&format!(
            "X-Poracode-Environment-Authorization: Bearer {reader}\r\n"
        )),
        Err(403)
    );
    assert_eq!(
        answer(&format!(
            "X-Poracode-Environment-Authorization: Bearer {access}\r\nAuthorization: Bearer child\r\n"
        )),
        Ok(())
    );
}

#[test]
fn a_large_body_is_not_read_before_its_sender_is_authenticated() {
    let (_dir, state, auth, access) = state_with_auth();
    let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
    let reader = auth
        .exchange_pairing(&pairing, Some(&["session:read".to_owned()]), None)
        .expect("exchange");
    let reader = reader["accessToken"].as_str().expect("access");
    // Only the head is sent: an answer proves the body was never waited for.
    let answer = |authorization: &str, length: usize| {
        let head = format!(
            "POST /api/settings HTTP/1.1\r\nHost: localhost\r\n{authorization}Content-Length: {length}\r\n\r\n"
        );
        admit_large_body(head.as_bytes(), &state).map_err(|response| response.status)
    };
    let large = 2 * MAX_BODY_BYTES;
    assert_eq!(answer("", large), Err(401));
    assert_eq!(
        answer("Authorization: Bearer nonsense\r\n", large),
        Err(401)
    );
    assert_eq!(
        answer(&format!("Authorization: Bearer {reader}\r\n"), large),
        Err(403)
    );
    assert_eq!(
        answer(&format!("Authorization: Bearer {access}\r\n"), large),
        Ok(())
    );

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let mut client = TcpStream::connect(listener.local_addr().expect("addr")).expect("connect");
    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().expect("accept");
        let admit = |head: &[u8]| admit_large_body(head, &state);
        read_request_head(
            &mut Connection::from(stream),
            Duration::from_secs(30),
            None,
            &admit,
        )
    });
    client
        .write_all(
            format!("POST /api/settings HTTP/1.1\r\nContent-Length: {large}\r\n\r\n").as_bytes(),
        )
        .expect("head");
    let read = server.join().expect("reader thread");
    assert!(matches!(read, HeadRead::Refused(response) if response.status == 401));
}

#[test]
fn slow_drip_head_hits_the_total_deadline() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    let mut client = std::net::TcpStream::connect(addr).expect("connect");
    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().expect("accept");
        read_request_head(
            &mut Connection::from(stream),
            Duration::from_millis(150),
            None,
            &|_| Ok(()),
        )
    });
    let request = b"GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n";
    let writer = std::thread::spawn(move || {
        for byte in request {
            if client.write_all(&[*byte]).is_err() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    });
    match server.join().expect("reader thread") {
        HeadRead::TimedOut => {}
        _ => assert!(false, "slow-drip head must time out"),
    }
    let _ = writer.join();
}

#[test]
fn desktop_id_identity_file_is_created_reused_and_repaired() {
    let dir = tempfile::tempdir().expect("tempdir");
    let base = dir.path().join("host-root");
    let first = read_or_create_desktop_id(&base);
    assert!(!first.is_empty());
    let path = base.join("remote-access-identity.json");
    let persisted: Value =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("identity file"))
            .expect("identity JSON");
    assert_eq!(persisted["desktopId"], json!(first));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path)
            .expect("identity metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    // Reuse: a second read returns the same id untouched.
    assert_eq!(read_or_create_desktop_id(&base), first);
    // Corrupt content is replaced with a fresh identity.
    std::fs::write(&path, "not json").expect("corrupt identity");
    let repaired = read_or_create_desktop_id(&base);
    assert_ne!(repaired, first);
    assert_eq!(read_or_create_desktop_id(&base), repaired);
}

#[test]
fn malformed_expected_version_is_rejected_not_ignored() {
    let wrap = |value: Value| {
        let mut map = serde_json::Map::new();
        map.insert("expectedVersion".to_owned(), value);
        expected_version(&map)
    };
    assert_eq!(wrap(json!(2)), Ok(Some(2)));
    assert_eq!(wrap(json!("3")), Ok(Some(3)));
    assert_eq!(wrap(Value::Null), Ok(None));
    assert_eq!(expected_version(&serde_json::Map::new()), Ok(None));
    for malformed in [
        json!(true),
        json!(1.5),
        json!(-1),
        json!([1]),
        json!({"v": 1}),
        json!("soon"),
        json!("-2"),
    ] {
        assert_eq!(wrap(malformed), Err(()));
    }
}

#[test]
fn relay_binding_protects_pairing_refresh_and_ticket_exchange() {
    let dir = tempfile::tempdir().expect("temporary auth directory");
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
    let state = state().with_auth(auth).with_relay_binding(Some(
        crate::relay_binding::RelayBinding::new("server", "fixture").expect("create binding"),
    ));
    let send = |path: &str, body: Value, token: &str, hop: Option<&str>| {
        let mut request = request_with_body("POST", path, token, body);
        if let Some(marker) = hop {
            request
                .headers
                .push(("x-poracode-relay-request".into(), marker.into()));
        }
        let Dispatch::Respond(response) = dispatch(&request, loopback_peer(), &state) else {
            panic!("expected response");
        };
        response
    };
    let hop = Some(state.relay_hop.as_str());
    let response = send(
        "/oauth/token/",
        json!({"grantType":"pairing-token","credential":pairing}),
        "",
        hop,
    );
    assert_eq!(response.status, 200);
    let grant: Value = serde_json::from_slice(&response.body).expect("pairing grant");
    let access = grant["accessToken"].as_str().expect("access token");
    let refresh = grant["refreshToken"].as_str().expect("refresh token");
    assert!(access.starts_with("lcb1_") && refresh.starts_with("lcb1_"));
    let ticket = "/api/auth/websocket-ticket";
    assert_eq!(send(ticket, json!({}), access, None).status, 401);
    assert_eq!(send(ticket, json!({}), access, Some("forged")).status, 403);
    assert_eq!(send(ticket, json!({}), access, hop).status, 200);
    let rotate = json!({"grantType":"refresh_token","refresh_token":refresh});
    assert_eq!(send("/oauth/token", rotate.clone(), "", None).status, 401);
    let response = send("/oauth/token", rotate, "", hop);
    assert_eq!(response.status, 200);
    let rotated: Value = serde_json::from_slice(&response.body).expect("rotation grant");
    for key in ["accessToken", "refreshToken"] {
        assert!(
            rotated[key]
                .as_str()
                .expect("rotated token")
                .starts_with("lcb1_")
        );
    }
    assert_eq!(
        send(
            ticket,
            json!({}),
            rotated["accessToken"]
                .as_str()
                .expect("rotated access token"),
            hop
        )
        .status,
        200
    );
}

#[test]
fn oauth_token_validates_pairing_client_metadata_before_burning_the_credential() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
    let state = ServerState::new("owner-gen".to_owned(), json!({})).with_auth(auth);
    let exchange = |client: Value| {
        let request = request_with_body(
            "POST",
            "/oauth/token",
            "",
            json!({
                "grantType": "pairing-token",
                "credential": pairing,
                "client": client,
            }),
        );
        match dispatch(&request, loopback_peer(), &state) {
            Dispatch::Respond(response) => response,
            _ => Response::error(500, "unexpected_upgrade"),
        }
    };

    // Every non-conforming shape is refused before the single-use
    // credential is consumed.
    for client in [
        json!("Mac"),
        Value::Null,
        json!([1]),
        json!({"label": ""}),
        json!({"label": 7}),
        json!({"deviceType": "toaster"}),
        json!({"deviceType": null}),
        json!({"os": ""}),
        json!({"os": true}),
    ] {
        let response = exchange(client.clone());
        assert_eq!(response.status, 400, "{client}");
        assert_eq!(error_code(&response), "invalid_request", "{client}");
    }

    // The credential survived those refusals; a conforming value is
    // accepted and unknown keys are stripped like the schema's parse.
    let response = exchange(json!({
        "label": "Studio Mac",
        "deviceType": "desktop",
        "os": "macOS",
        "trackpad": true,
    }));
    assert_eq!(response.status, 200, "{}", body_text(&response));
    let grant: Value = serde_json::from_slice(&response.body).expect("grant JSON");
    assert!(grant["sessionId"].is_string(), "{grant}");

    let response = list_v1_auth_sessions(&state);
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).expect("sessions JSON");
    assert_eq!(
        body["sessions"][0]["client"],
        json!({"label": "Studio Mac", "deviceType": "desktop", "os": "macOS"}),
        "{body}"
    );
    // An absent `client` stays optional.
    let (second_pairing, _, _) = {
        let auth = state.auth.clone().expect("auth attached");
        auth.mint_pairing().expect("mint second pairing")
    };
    let request = request_with_body(
        "POST",
        "/oauth/token",
        "",
        json!({ "grantType": "pairing-token", "credential": second_pairing }),
    );
    let response = match dispatch(&request, loopback_peer(), &state) {
        Dispatch::Respond(response) => response,
        _ => Response::error(500, "unexpected_upgrade"),
    };
    assert_eq!(response.status, 200, "{}", body_text(&response));
}

#[test]
fn supervisor_sessions_route_lists_live_sessions_and_requires_auth() {
    let (_dir, state, _auth, access) = state_with_auth();
    let sessions = Arc::new(SupervisorSessionRegistry::new());
    sessions
        .register(poracode_supervisor::SupervisorSessionRegistration {
            thread_id: "thread-1".to_owned(),
            provider_id: "claude".to_owned(),
            instance_id: Some("work".to_owned()),
            runtime_lane: RuntimeLane::NodeSidecar,
            generation: poracode_custody::ExecutionGeneration([7; 16]),
            started_at_ms: 1_000,
        })
        .expect("register session");
    let state = state.with_supervisor_sessions(sessions);

    let unauthenticated = Request {
        method: "GET".to_owned(),
        raw_target: "/api/v1/supervisor/sessions".to_owned(),
        path: "/api/v1/supervisor/sessions".to_owned(),
        query: Vec::new(),
        headers: Vec::new(),
        body: hyper::body::Bytes::new(),
    };
    assert_eq!(api_dispatch(&unauthenticated, &state).status, 401);

    let response = api_dispatch(
        &v1_request("GET", "/api/v1/supervisor/sessions", &access),
        &state,
    );
    assert_eq!(response.status, 200, "{}", body_text(&response));
    let body: Value = serde_json::from_slice(&response.body).expect("sessions JSON");
    assert_eq!(body["sessions"].as_array().map(Vec::len), Some(1), "{body}");
    assert_eq!(body["sessions"][0]["threadId"], json!("thread-1"), "{body}");
    assert_eq!(body["sessions"][0]["providerId"], json!("claude"), "{body}");
    assert_eq!(body["sessions"][0]["instanceId"], json!("work"), "{body}");
    assert_eq!(
        body["sessions"][0]["runtimeLane"],
        json!("node_sidecar"),
        "{body}"
    );
    assert_eq!(
        body["sessions"][0]["generation"],
        json!("07070707070707070707070707070707"),
        "{body}"
    );
    assert_eq!(body["sessions"][0]["status"], json!("launching"), "{body}");
    assert_eq!(body["sessions"][0]["attention"], json!("none"), "{body}");
    assert_eq!(body["sessions"][0]["startedAtMs"], json!(1_000), "{body}");

    // Without an attached registry the route is unavailable, not empty.
    let (_bare_dir, bare, _bare_auth, bare_access) = state_with_auth();
    let response = api_dispatch(
        &v1_request("GET", "/api/v1/supervisor/sessions", &bare_access),
        &bare,
    );
    assert_eq!(response.status, 503);
    assert_eq!(error_code(&response), "supervisor_sessions_not_configured");
}

#[test]
fn supervisor_plan_route_resolves_class1_class2_and_class3_providers() {
    let manifests = json!([{
        "id": "qwen",
        "displayName": "Qwen Code",
        "binary": "qwen",
        "acpArgs": ["--acp"],
        "supportsMcp": true,
        "supportsSteering": false,
        "supportsSessionResume": true,
        "hookSupported": false
    }]);
    let dispatcher =
        ProviderRuntimeDispatcher::from_manifests_json(&manifests.to_string()).expect("dispatch");
    let (_dir, state, _auth, access) = state_with_auth();
    let state = state.with_provider_dispatcher(Arc::new(dispatcher));
    let plan_for = |provider_id: &str| {
        api_dispatch(
            &v1_request(
                "GET",
                &format!("/api/v1/supervisor/providers/{provider_id}/plan"),
                &access,
            ),
            &state,
        )
    };

    let response = plan_for("codex");
    assert_eq!(response.status, 200, "{}", body_text(&response));
    let body: Value = serde_json::from_slice(&response.body).expect("plan JSON");
    assert_eq!(body["plan"]["providerId"], json!("codex"), "{body}");
    assert_eq!(body["plan"]["class"], json!("class2_native"), "{body}");
    assert_eq!(body["plan"]["lane"], json!("codex_json_rpc"), "{body}");
    assert_eq!(body["plan"]["manifest"], Value::Null, "{body}");

    let response = plan_for("claude:work");
    assert_eq!(response.status, 200, "{}", body_text(&response));
    let body: Value = serde_json::from_slice(&response.body).expect("plan JSON");
    assert_eq!(
        body["plan"]["class"],
        json!("class3_node_sidecar"),
        "{body}"
    );
    assert_eq!(body["plan"]["lane"], json!("node_sidecar"), "{body}");
    assert_eq!(body["plan"]["instanceId"], json!("work"), "{body}");

    let response = plan_for("qwen");
    assert_eq!(response.status, 200, "{}", body_text(&response));
    let body: Value = serde_json::from_slice(&response.body).expect("plan JSON");
    assert_eq!(body["plan"]["class"], json!("class1_acp"), "{body}");
    assert_eq!(body["plan"]["lane"], json!("acp"), "{body}");
    assert_eq!(body["plan"]["manifest"]["id"], json!("qwen"), "{body}");
    assert_eq!(
        body["plan"]["manifest"]["supportsSteering"],
        json!(false),
        "{body}"
    );

    let response = plan_for("not-a-provider");
    assert_eq!(response.status, 404);
    assert_eq!(error_code(&response), "provider_not_found");

    let response = plan_for(" ");
    assert_eq!(response.status, 400);
    assert_eq!(error_code(&response), "invalid_provider_id");
}

#[test]
fn wake_addr_translates_unspecified_bind_addresses_to_loopback() {
    let v4_any: SocketAddr = "0.0.0.0:4321".parse().expect("v4 any");
    assert_eq!(
        crate::shutdown::wake_addr_for(v4_any),
        "127.0.0.1:4321".parse().expect("v4 loopback")
    );
    let v6_any: SocketAddr = "[::]:4321".parse().expect("v6 any");
    assert_eq!(
        crate::shutdown::wake_addr_for(v6_any),
        "[::1]:4321".parse().expect("v6 loopback")
    );
    let explicit: SocketAddr = "127.0.0.1:4321".parse().expect("v4 explicit");
    assert_eq!(crate::shutdown::wake_addr_for(explicit), explicit);
}

#[test]
fn identity_label_missing_protocol_version_and_oauth_rate_limit_parity() {
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(
        dir.path().join("remote-access-identity.json"),
        r#"{"desktopId":"srv-custom","label":"Relay Test Server"}"#,
    )
    .expect("write identity");
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("mint pairing");
    let exchanged = auth
        .exchange_pairing(&pairing, Some(&["projects:manage".to_owned()]), None)
        .expect("exchange");
    let access_token = exchanged["accessToken"]
        .as_str()
        .expect("access token")
        .to_owned();
    let state = ServerState::new("owner-gen".to_owned(), json!({}))
        .with_base_dir(dir.path().to_path_buf())
        .with_auth(auth);

    let desc = state.environment_descriptor();
    assert_eq!(desc["desktopId"], json!("srv-custom"));
    assert_eq!(desc["label"], json!("Relay Test Server"));

    let missing_header_req = Request {
        method: "POST".to_owned(),
        raw_target: "/api/projects/command".to_owned(),
        path: "/api/projects/command".to_owned(),
        query: Vec::new(),
        headers: vec![
            ("authorization".to_owned(), format!("Bearer {access_token}")),
            ("content-type".to_owned(), "application/json".to_owned()),
        ],
        body: hyper::body::Bytes::from_static(br#"{"command":{"action":"upsert","project":{"id":"p1","name":"P1","location":{"kind":"posix","path":"/tmp/p1"}}}}"#),
    };
    let missing_resp = match dispatch(&missing_header_req, loopback_peer(), &state) {
        Dispatch::Respond(r) => r,
        _ => Response::error(500, "unexpected_upgrade"),
    };
    assert_eq!(missing_resp.status, 409, "{}", body_text(&missing_resp));
    assert_eq!(error_code(&missing_resp), "protocol_version_mismatch");

    for attempt in 0..20 {
        let mut req = request_with_body(
            "POST",
            "/oauth/token",
            "",
            json!({ "grantType": "pairing-token", "credential": format!("bad-{attempt}") }),
        );
        req.headers
            .push(("x-poracode-relay-request".into(), state.relay_hop.clone()));
        req.headers
            .push(("x-forwarded-for".to_owned(), "relay:visitor-1".to_owned()));
        let resp = match dispatch(&req, loopback_peer(), &state) {
            Dispatch::Respond(r) => r,
            _ => Response::error(500, "unexpected_upgrade"),
        };
        assert_eq!(resp.status, 401, "attempt {attempt}: {}", body_text(&resp));
    }
    let mut blocked_req = request_with_body(
        "POST",
        "/oauth/token",
        "",
        json!({ "grantType": "pairing-token", "credential": "bad-20" }),
    );
    blocked_req
        .headers
        .push(("x-poracode-relay-request".into(), state.relay_hop.clone()));
    blocked_req
        .headers
        .push(("x-forwarded-for".to_owned(), "relay:visitor-1".to_owned()));
    let blocked_resp = match dispatch(&blocked_req, loopback_peer(), &state) {
        Dispatch::Respond(r) => r,
        _ => Response::error(500, "unexpected_upgrade"),
    };
    assert_eq!(blocked_resp.status, 429, "{}", body_text(&blocked_resp));
    assert_eq!(error_code(&blocked_resp), "rate_limited");
    for (marker, identity) in [
        (state.relay_hop.as_str(), "relay:visitor-2"),
        ("forged", "relay:visitor-1"),
    ] {
        let mut other = request_with_body(
            "POST",
            "/oauth/token",
            "",
            json!({
                "grantType": "pairing-token", "credential": "invalid",
            }),
        );
        other
            .headers
            .push(("x-poracode-relay-request".into(), marker.into()));
        other
            .headers
            .push(("x-forwarded-for".into(), identity.into()));
        assert_eq!(oauth_token(&other, loopback_peer(), &state).status, 401);
    }
}

#[test]
fn cors_preflight_and_origin_policy() {
    let state = ServerState::new("owner-gen".to_owned(), json!({}));
    let header_value = |resp: &Response, name: &str| -> Option<String> {
        resp.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.clone())
    };

    let preflight = Request {
        method: "OPTIONS".to_owned(),
        raw_target: "/oauth/token".to_owned(),
        path: "/oauth/token".to_owned(),
        query: Vec::new(),
        headers: vec![
            ("origin".to_owned(), "http://127.0.0.1:64145".to_owned()),
            ("host".to_owned(), "127.0.0.1:49200".to_owned()),
        ],
        body: hyper::body::Bytes::new(),
    };
    let Dispatch::Respond(preflight_resp) = dispatch(&preflight, loopback_peer(), &state) else {
        panic!("unexpected upgrade");
    };
    assert_eq!(preflight_resp.status, 204);
    assert_eq!(
        header_value(&preflight_resp, "access-control-allow-origin").as_deref(),
        Some("http://127.0.0.1:64145")
    );
    assert_eq!(
        header_value(&preflight_resp, "access-control-max-age").as_deref(),
        Some("600")
    );
    let allow_headers =
        header_value(&preflight_resp, "access-control-allow-headers").expect("allow-headers");
    assert!(allow_headers.contains("authorization"));
    assert!(allow_headers.contains("x-poracode-protocol-version"));
    assert!(allow_headers.contains("x-poracode-command-id"));

    let get_req = Request {
        method: "GET".to_owned(),
        raw_target: "/healthz".to_owned(),
        path: "/healthz".to_owned(),
        query: Vec::new(),
        headers: vec![("origin".to_owned(), "http://127.0.0.1:64145".to_owned())],
        body: hyper::body::Bytes::new(),
    };
    let Dispatch::Respond(get_resp) = dispatch(&get_req, loopback_peer(), &state) else {
        panic!("unexpected upgrade");
    };
    assert_eq!(get_resp.status, 200);
    assert_eq!(
        header_value(&get_resp, "access-control-allow-origin").as_deref(),
        Some("http://127.0.0.1:64145")
    );
    assert_eq!(header_value(&get_resp, "vary").as_deref(), Some("Origin"));

    let evil_req = Request {
        method: "GET".to_owned(),
        raw_target: "/healthz".to_owned(),
        path: "/healthz".to_owned(),
        query: Vec::new(),
        headers: vec![("origin".to_owned(), "https://evil.example".to_owned())],
        body: hyper::body::Bytes::new(),
    };
    let Dispatch::Respond(evil_resp) = dispatch(&evil_req, loopback_peer(), &state) else {
        panic!("unexpected upgrade");
    };
    assert_eq!(evil_resp.status, 403);
    assert_eq!(error_code(&evil_resp), "origin_not_allowed");
    assert_eq!(
        header_value(&evil_resp, "access-control-allow-origin"),
        None
    );

    let packaged_req = Request {
        method: "GET".to_owned(),
        raw_target: "/healthz".to_owned(),
        path: "/healthz".to_owned(),
        query: Vec::new(),
        headers: vec![("origin".to_owned(), "file://".to_owned())],
        body: hyper::body::Bytes::new(),
    };
    let Dispatch::Respond(packaged_loopback) = dispatch(&packaged_req, loopback_peer(), &state)
    else {
        panic!("unexpected upgrade");
    };
    assert_eq!(packaged_loopback.status, 200);
    assert_eq!(
        header_value(&packaged_loopback, "access-control-allow-origin").as_deref(),
        Some("file://")
    );

    let remote_peer: SocketAddr = "198.51.100.12:44321".parse().expect("remote peer");
    let Dispatch::Respond(packaged_remote) = dispatch(&packaged_req, remote_peer, &state) else {
        panic!("unexpected upgrade");
    };
    assert_eq!(packaged_remote.status, 403);
    assert_eq!(error_code(&packaged_remote), "origin_not_allowed");
    assert_eq!(
        header_value(&packaged_remote, "access-control-allow-origin"),
        None
    );

    let null_req = Request {
        method: "GET".to_owned(),
        raw_target: "/healthz".to_owned(),
        path: "/healthz".to_owned(),
        query: Vec::new(),
        headers: vec![("origin".to_owned(), "null".to_owned())],
        body: hyper::body::Bytes::new(),
    };
    let Dispatch::Respond(null_resp) = dispatch(&null_req, loopback_peer(), &state) else {
        panic!("unexpected upgrade");
    };
    assert_eq!(null_resp.status, 403);
    assert_eq!(error_code(&null_resp), "origin_not_allowed");
}

#[test]
fn desktop_lan_requires_authentication() {
    let state = ServerState::new("test".to_owned(), json!({})).with_host_mode("desktop");
    let result = HttpServer::bind_desktop_remote_access("127.0.0.1", 0, state, None);
    assert_eq!(
        result
            .err()
            .expect("must reject missing desktop auth")
            .kind(),
        std::io::ErrorKind::PermissionDenied
    );
}

#[test]
fn plaintext_bind_requires_lan_acknowledgement() {
    for host in [
        "localhost",
        "127.0.0.2",
        "::1",
        "[::1]",
        "100.64.0.1",
        "100.127.255.254",
    ] {
        assert!(plaintext_bind_host(host, false).is_ok(), "{host}");
    }
    for host in [
        "0.0.0.0",
        "::",
        "192.168.1.1",
        "100.63.255.255",
        "100.128.0.1",
        "127.example.org",
        "example.org",
    ] {
        assert!(plaintext_bind_host(host, false).is_err(), "{host}");
        assert!(plaintext_bind_host(host, true).is_ok(), "{host}");
    }
}

#[test]
fn http_compression_and_etag_conditional_304() {
    let header_val = |resp: &Response, name: &str| -> Option<String> {
        resp.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.clone())
    };
    let payload = json!({ "items": vec!["hello world ".repeat(16); 32] });
    let body_bytes = serde_json::to_vec(&payload).expect("serialize payload");

    let plain_req = Request {
        method: "GET".to_owned(),
        raw_target: "/api/threads/t1/history/items".to_owned(),
        path: "/api/threads/t1/history/items".to_owned(),
        query: Vec::new(),
        headers: vec![("accept-encoding".to_owned(), "identity".to_owned())],
        body: hyper::body::Bytes::new(),
    };
    let mut plain_resp = Response::json(200, payload.clone());
    finalize_http_response(&plain_req, &mut plain_resp);
    assert_eq!(plain_resp.status, 200);
    assert_eq!(header_val(&plain_resp, "content-encoding"), None);
    assert_eq!(plain_resp.body, body_bytes);
    let etag = header_val(&plain_resp, "etag").expect("etag header");

    let gzip_req = Request {
        method: "GET".to_owned(),
        raw_target: "/api/threads/t1/history/items".to_owned(),
        path: "/api/threads/t1/history/items".to_owned(),
        query: Vec::new(),
        headers: vec![("accept-encoding".to_owned(), "deflate, gzip".to_owned())],
        body: hyper::body::Bytes::new(),
    };
    let mut gzip_resp = Response::json(200, payload.clone());
    finalize_http_response(&gzip_req, &mut gzip_resp);
    assert_eq!(gzip_resp.status, 200);
    assert_eq!(
        header_val(&gzip_resp, "content-encoding").as_deref(),
        Some("gzip")
    );
    assert_eq!(
        header_val(&gzip_resp, "etag").as_deref(),
        Some(etag.as_str())
    );
    assert!(gzip_resp.body.len() < body_bytes.len());
    let mut decoder = flate2::read::GzDecoder::new(&gzip_resp.body[..]);
    let mut decoded = Vec::new();
    std::io::Read::read_to_end(&mut decoder, &mut decoded).expect("gunzip");
    assert_eq!(decoded, body_bytes);

    let cached_req = Request {
        method: "GET".to_owned(),
        raw_target: "/api/threads/t1/history/items".to_owned(),
        path: "/api/threads/t1/history/items".to_owned(),
        query: Vec::new(),
        headers: vec![
            ("accept-encoding".to_owned(), "gzip".to_owned()),
            ("if-none-match".to_owned(), etag.clone()),
        ],
        body: hyper::body::Bytes::new(),
    };
    let mut cached_resp = Response::json(200, payload);
    finalize_http_response(&cached_req, &mut cached_resp);
    assert_eq!(cached_resp.status, 304);
    assert!(cached_resp.body.is_empty());
    assert_eq!(header_val(&cached_resp, "content-encoding"), None);
    assert_eq!(
        header_val(&cached_resp, "etag").as_deref(),
        Some(etag.as_str())
    );
}

#[test]
fn metrics_includes_host_resource_admission_only_when_supervisor_is_attached() {
    let req = Request {
        method: "GET".to_owned(),
        raw_target: "/metrics".to_owned(),
        path: "/metrics".to_owned(),
        query: Vec::new(),
        headers: Vec::new(),
        body: hyper::body::Bytes::new(),
    };
    let without_sup = state();
    let Dispatch::Respond(resp_without) = dispatch(&req, loopback_peer(), &without_sup) else {
        panic!("expected direct /metrics response");
    };
    assert_eq!(resp_without.status, 200);
    let body_without: Value = serde_json::from_slice(&resp_without.body).expect("json without");
    assert!(body_without.get("hostResourceAdmission").is_none());

    let dir = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let events = Arc::new(EventBus::new());
    let scrollback =
        Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(Arc::clone(&db)));
    let sessions = Arc::new(SupervisorSessionRegistry::new());
    let native = Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
        dir.path().join("home"),
        Arc::clone(&db),
        Arc::clone(&events),
        scrollback,
        sessions,
    ));
    let with_sup = state().with_native_supervisor(native);
    let Dispatch::Respond(resp_with) = dispatch(&req, loopback_peer(), &with_sup) else {
        panic!("expected direct /metrics response");
    };
    assert_eq!(resp_with.status, 200);
    let body_with: Value = serde_json::from_slice(&resp_with.body).expect("json with");
    assert!(body_with["hostResourceAdmission"]["gitProcesses"]["short"]["limit"].is_u64());
    assert!(body_with["hostResourceAdmission"]["gitProcesses"]["environments"].is_object());
}

#[test]
fn metrics_includes_process_and_remote_sections_and_legacy_settings_redacts_secrets() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let events = Arc::new(EventBus::new());
    let settings = Arc::new(
        crate::settings_authority::SettingsAuthority::open_with_legacy_db(dir.path(), Some(&db))
            .expect("settings"),
    );
    let (pairing, _, _) = auth.mint_pairing().expect("pairing");
    let token = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange")["accessToken"]
        .as_str()
        .expect("token")
        .to_owned();

    let state = ServerState::new("gen-metrics".to_owned(), json!({ "ok": true }))
        .with_db(Arc::clone(&db))
        .with_auth(Arc::clone(&auth))
        .with_events(Arc::clone(&events))
        .with_settings(Arc::clone(&settings));

    let req = Request {
        method: "GET".to_owned(),
        raw_target: "/metrics".to_owned(),
        path: "/metrics".to_owned(),
        query: Vec::new(),
        headers: Vec::new(),
        body: hyper::body::Bytes::new(),
    };
    let Dispatch::Respond(metrics_resp) = dispatch(&req, loopback_peer(), &state) else {
        panic!("expected direct /metrics response");
    };
    assert_eq!(metrics_resp.status, 200);
    let metrics: Value = serde_json::from_slice(&metrics_resp.body).expect("metrics JSON");
    assert!(metrics["process"]["uptimeSeconds"].is_u64());
    assert!(metrics["process"]["rssBytes"].is_u64());
    assert_eq!(metrics["process"]["heapUsedBytes"], json!(0));
    assert!(metrics["remote"]["activeWebSocketClients"].is_u64());
    assert!(metrics["remote"]["eventBufferEntries"].is_u64());
    assert!(metrics["remote"]["lastEventSeq"].is_u64());

    // Seed an MCP server secret and verify both legacy settings responses redact it.
    crate::settings_authority::write_compat_settings_patch(
        Some(&settings),
        Some(&db),
        &events,
        &json!({
            "mcpServers": [{
                "id": "srv1",
                "name": "srv1",
                "transport": {
                    "type": "http",
                    "url": "https://example.com/mcp",
                    "headers": { "Authorization": "Bearer super-secret-token" }
                }
            }]
        }),
        None,
        true,
        false,
    )
    .expect("seed settings");

    let legacy_req = Request {
        method: "GET".to_owned(),
        raw_target: "/api/settings".to_owned(),
        path: "/api/settings".to_owned(),
        query: Vec::new(),
        headers: vec![("authorization".to_owned(), format!("Bearer {token}"))],
        body: hyper::body::Bytes::new(),
    };
    let Dispatch::Respond(legacy_resp) = dispatch(&legacy_req, loopback_peer(), &state) else {
        panic!("expected legacy settings response");
    };
    assert_eq!(legacy_resp.status, 200);
    let raw = String::from_utf8_lossy(&legacy_resp.body);
    assert!(!raw.contains("super-secret-token"));
    assert!(!raw.contains("mcpServers"), "{raw}");
    let put = Request {
        method: "PUT".to_owned(),
        body: hyper::body::Bytes::from_static(br#"{"themeMode":"dark"}"#),
        ..legacy_req
    };
    let response = put_settings(&put, &state, &db);
    assert_eq!(response.status, 200);
    assert!(!String::from_utf8_lossy(&response.body).contains("super-secret-token"));
    assert!(!String::from_utf8_lossy(&response.body).contains("mcpServers"));
    assert!(settings.read_full().expect("settings").settings["mcpServers"][0]["transport"]["headers"]["Authorization"].is_string());
}

#[test]
fn environment_parent_authorization_is_separate_and_never_forwarded() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("mint");
    let access = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange")["accessToken"]
        .as_str()
        .expect("access token")
        .to_owned();
    let state = ServerState::new("gen-env-auth".to_owned(), json!({}))
        .with_auth(auth)
        .with_base_dir(dir.path().to_path_buf());
    let request = |headers: &str| {
        parse_request(
            format!("GET /api/environments/env-1/proxy/api/snapshot HTTP/1.1\r\nHost: localhost\r\n{headers}\r\n").as_bytes(),
            Vec::new(),
        )
    };
    let explicit = request(&format!(
        "X-Poracode-Environment-Authorization: bEaReR {access}\r\nAuthorization: Bearer child-token\r\n"
    ));
    assert_eq!(
        require_environment_parent(&explicit, &state).ok().flatten(),
        Some("Bearer child-token")
    );
    let parent_only = request(&format!(
        "X-Poracode-Environment-Authorization: Bearer {access}\r\n"
    ));
    assert!(matches!(
        require_environment_parent(&parent_only, &state),
        Ok(None)
    ));
    let legacy = request(&format!("Authorization: Bearer {access}\r\n"));
    let Dispatch::Respond(denied) = dispatch(&legacy, loopback_peer(), &state) else {
        panic!("expected missing parent credential");
    };
    assert_eq!(denied.status, 401);
    assert_eq!(error_code(&denied), "missing_environment_authorization");
    for headers in [
        format!("X-Poracode-Environment-Authorization: Bearer {access}\r\nAuthorization: Bearer {access}\r\n"),
        format!("X-Poracode-Environment-Authorization: Bearer {access}\r\nX-Poracode-Environment-Authorization: Bearer {access}\r\n"),
        format!("X-Poracode-Environment-Authorization: Bearer {access}\r\nAuthorization: Bearer a\r\nAuthorization: Bearer b\r\n"),
        "X-Poracode-Environment-Authorization: Bearer invalid\r\nAuthorization: Bearer child-token\r\n".to_owned(),
        "Authorization: Bearer invalid\r\n".to_owned(),
    ] {
        assert!(require_environment_parent(&request(&headers), &state).is_err());
    }
    let outside = parse_request(
        b"GET /api/snapshot HTTP/1.1\r\nHost: localhost\r\nX-Poracode-Environment-Authorization: Bearer invalid\r\n\r\n",
        Vec::new(),
    );
    assert!(
        matches!(dispatch(&outside, loopback_peer(), &state), Dispatch::Respond(response) if response.status == 403)
    );
}

#[test]
fn legacy_environment_proxy_rejects_http_and_ws_without_dialing() {
    use std::io::{Read as _, Write as _};
    use std::net::{Shutdown, TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering};

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind upstream");
    let up_addr = listener.local_addr().expect("addr");
    listener
        .set_nonblocking(true)
        .expect("nonblocking upstream");

    let dir = tempfile::tempdir().expect("tempdir");
    let auth = Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let (pairing, _, _) = auth.mint_pairing().expect("mint");
    let access = auth.exchange_pairing(&pairing, None, None).expect("ex")["accessToken"]
        .as_str()
        .expect("tok")
        .to_owned();
    let state = ServerState::new("gen-proxy-e2e".to_owned(), json!({ "ok": true }))
        .with_auth(Arc::clone(&auth))
        .with_base_dir(dir.path().to_path_buf());

    let create_body = serde_json::to_vec(&json!({
        "id": "env-e2e",
        "label": "E2E",
        "baseUrl": format!("http://{up_addr}"),
        "childToken": "child-tok",
    }))
    .expect("json");
    let create_head = format!(
        "POST /api/environments HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {access}\r\nContent-Type: application/json\r\nx-poracode-protocol-version: {}\r\nContent-Length: {}\r\n\r\n",
        crate::REMOTE_PROTOCOL_VERSION,
        create_body.len()
    );
    let create_req = parse_request(create_head.as_bytes(), create_body);
    let Dispatch::Respond(create_resp) = dispatch(&create_req, loopback_peer(), &state) else {
        panic!("expected create response");
    };
    assert_eq!(create_resp.status, 400, "{}", body_text(&create_resp));
    std::fs::write(
        dir.path().join("remote-environments.json"),
        serde_json::to_vec(&json!({
            "formatVersion": 1,
            "environments": {"env-e2e": {
                "id": "env-e2e", "baseUrl": format!("http://{up_addr}"), "childToken": "child-tok",
            }}
        }))
        .expect("encode host endpoint"),
    )
    .expect("stage host endpoint");

    // Traversal attempt using encoded dot segments returns 400 before auth/proxying.
    let trav_req = parse_request(
        format!(
            "PUT /api/environments/env-e2e/proxy/%2e%2e/secret HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {access}\r\n\r\n"
        )
        .as_bytes(),
        Vec::new(),
    );
    let Dispatch::Respond(trav_resp) = dispatch(&trav_req, loopback_peer(), &state) else {
        panic!("expected 400 traversal response");
    };
    assert_eq!(trav_resp.status, 400);
    assert_eq!(error_code(&trav_resp), "invalid_environment_proxy_path");

    // A stored endpoint is not proof of a live verified SSH connection.
    let put_req = parse_request(
        format!(
            "PUT /api/environments/env-e2e/proxy/v1/echo?x=1 HTTP/1.1\r\nHost: localhost\r\nX-Poracode-Environment-Authorization: Bearer {access}\r\n\r\n"
        )
        .as_bytes(),
        Vec::new(),
    );
    let Dispatch::Respond(put_resp) = dispatch(&put_req, loopback_peer(), &state) else {
        panic!("expected proxy response");
    };
    assert_eq!(put_resp.status, 503, "{}", body_text(&put_resp));
    assert_eq!(error_code(&put_resp), "environment_disconnected");
    assert!(!body_text(&put_resp).contains("child-tok"));
    assert_eq!(
        listener.accept().expect_err("no HTTP dial").kind(),
        std::io::ErrorKind::WouldBlock
    );

    // The live WebSocket endpoint must also refuse the stored endpoint.
    let server = Arc::new(HttpServer::bind("127.0.0.1", 0, state).expect("bind http server"));
    let addr = server.local_addr().expect("addr");
    let srv_shutdown = Arc::new(AtomicBool::new(false));
    let srv_signal = Arc::new(crate::shutdown::ShutdownSignal::new());
    let srv_bg = Arc::clone(&server);
    let sh_bg = Arc::clone(&srv_shutdown);
    let sig_bg = Arc::clone(&srv_signal);
    let srv_thread = std::thread::spawn(move || srv_bg.serve_with_signal(&sh_bg, &sig_bg));

    let mut cli = TcpStream::connect(addr).expect("connect server");
    cli.set_read_timeout(Some(Duration::from_secs(3)))
        .expect("timeout");
    let session = auth
        .authenticate(&access, crate::http_v3::ENV_USE)
        .expect("environment session");
    let scopes = crate::http_v3::ENV_USE
        .iter()
        .map(|s| s.to_string())
        .collect::<Vec<_>>();
    let (ticket, _) = auth
        .issue_environment_ws_ticket(&access, "env-e2e", &scopes, crate::auth::WS_TICKET_TTL_MS)
        .expect("environment ticket");
    let upgrade_req = format!(
        "GET /api/environments/env-e2e/proxy/ws?ticket=child&parentTicket={ticket}&stream=1 HTTP/1.1\r\nHost: {addr}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    for malformed in [
        upgrade_req.replace("parentTicket=", "unexpected="),
        upgrade_req.replace("parentTicket=", "parentTicket=bad&parentTicket="),
        upgrade_req.replace(
            "Upgrade: websocket",
            "X-Poracode-Relay-Request: forged\r\nUpgrade: websocket",
        ),
    ] {
        let Dispatch::Respond(response) = dispatch(
            &parse_request(malformed.as_bytes(), Vec::new()),
            loopback_peer(),
            server.state(),
        ) else {
            panic!("invalid upgrade accepted")
        };
        assert!(matches!(response.status, 401 | 403));
    }
    cli.write_all(upgrade_req.as_bytes())
        .expect("send ws upgrade");
    cli.flush().expect("flush");
    let mut head_buf = Vec::new();
    let mut b = [0u8; 1];
    while !head_buf.ends_with(b"\r\n\r\n") {
        cli.read_exact(&mut b).expect("read head byte");
        head_buf.push(b[0]);
    }
    let head_str = String::from_utf8_lossy(&head_buf);
    assert!(head_str.starts_with("HTTP/1.1 503"), "{head_str}");
    assert!(!head_str.contains("child-tok"));
    assert_eq!(
        listener.accept().expect_err("no WebSocket dial").kind(),
        std::io::ErrorKind::WouldBlock
    );
    assert!(auth.revoke_session(&session.session_id).expect("revoke"));
    let _ = cli.shutdown(Shutdown::Both);
    srv_shutdown.store(true, Ordering::Release);
    srv_signal.trigger();
    let _ = srv_thread.join();
}

fn get_with_host(path: &str, host: Option<&str>) -> Request {
    Request {
        method: "GET".to_owned(),
        raw_target: path.to_owned(),
        path: path.to_owned(),
        query: Vec::new(),
        headers: host
            .map(|host| ("host".to_owned(), host.to_owned()))
            .into_iter()
            .collect(),
        body: hyper::body::Bytes::new(),
    }
}

fn status_for(state: &ServerState, request: &Request, peer: SocketAddr) -> u16 {
    match dispatch(request, peer, state) {
        Dispatch::Respond(response) => response.status,
        _ => panic!("unexpected upgrade"),
    }
}

#[test]
fn rebound_host_names_are_refused_before_any_route() {
    let mut state = state();
    state.listen = Some("0.0.0.0:49152".parse().expect("listen"));
    state.update_trust(|trust| {
        trust.set_published(vec!["https://mybox.tailnet-example.ts.net".to_owned()]);
    });
    let lan: SocketAddr = "192.168.1.20:50000".parse().expect("lan peer");
    for path in ["/metrics", "/.well-known/poracode/environment", "/healthz"] {
        for host in [
            Some("attacker.example.net"),
            Some("attacker.example.net:49152"),
            Some("elsewhere.tailnet-example.ts.net"),
            Some("mybox.tailnet-example.ts.net:8443"),
            None,
        ] {
            let Dispatch::Respond(response) =
                dispatch(&get_with_host(path, host), loopback_peer(), &state)
            else {
                panic!("unexpected upgrade");
            };
            assert_eq!(response.status, 403, "{path} {host:?}");
            assert_eq!(error_code(&response), "host_not_allowed", "{path} {host:?}");
        }
    }
    // A device on the network must name the bound port.
    for host in ["192.168.1.5:80", "192.168.1.5:49153", "localhost:8000"] {
        let request = get_with_host("/healthz", Some(host));
        assert_eq!(status_for(&state, &request, lan), 403, "{host}");
    }
    for host in [
        "127.0.0.1:49152",
        "localhost:49152",
        "[::1]:49152",
        "192.168.1.5:49152",
        "192.168.1.5",
        "mybox.tailnet-example.ts.net",
        "mybox.tailnet-example.ts.net:443",
        "mybox.tailnet-example.ts.net:49152",
    ] {
        let request = get_with_host("/healthz", Some(host));
        assert_eq!(status_for(&state, &request, lan), 200, "{host}");
    }
    // An SSH or adb tunnel arrives from loopback naming the client's own port.
    for host in ["127.0.0.1:61000", "localhost:61000"] {
        let request = get_with_host("/healthz", Some(host));
        assert_eq!(status_for(&state, &request, loopback_peer()), 200, "{host}");
    }
    let request = get_with_host("/healthz", Some("192.168.1.5:61000"));
    assert_eq!(status_for(&state, &request, loopback_peer()), 403);
}

#[test]
fn a_pending_advertised_endpoint_answers_retry_instead_of_refusal() {
    let mut state = state();
    state.listen = Some("127.0.0.1:49152".parse().expect("listen"));
    state.update_trust(|trust| trust.set_endpoint_pending(true));
    let request = get_with_host("/healthz", Some("mybox.tailnet-example.ts.net"));
    let Dispatch::Respond(response) = dispatch(&request, loopback_peer(), &state) else {
        panic!("unexpected upgrade");
    };
    assert_eq!(response.status, 503);
    assert_eq!(error_code(&response), "host_starting");
    state.update_trust(|trust| trust.set_endpoint_pending(false));
    assert_eq!(status_for(&state, &request, loopback_peer()), 403);
}

#[test]
fn proxied_requests_are_never_direct_loopback() {
    let state = state();
    let metrics = |headers: &[(&str, &str)], state: &ServerState| {
        let mut request = get_with_host("/metrics", None);
        request.headers = headers
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect();
        status_for(state, &request, loopback_peer())
    };
    assert_eq!(metrics(&[], &state), 200);
    for header in ["x-forwarded-for", "forwarded", "x-real-ip"] {
        assert_eq!(metrics(&[(header, "203.0.113.9")], &state), 403, "{header}");
        assert_eq!(metrics(&[(header, "")], &state), 403, "{header} empty");
    }
    state.update_trust(|trust| trust.set_proxies(vec!["127.0.0.0/8".to_owned()]));
    assert_eq!(metrics(&[], &state), 403);
}

#[test]
fn token_exchange_budget_follows_the_visitor_only_behind_a_trusted_proxy() {
    let dir = tempfile::tempdir().expect("tempdir");
    let auth = Arc::new(AuthStore::open(dir.path()));
    let state = state().with_auth(auth);
    let exchange = |visitor: &str| {
        let mut request = request_with_body(
            "POST",
            "/oauth/token",
            "",
            json!({ "grantType": "pairing-token", "credential": "invalid" }),
        );
        request
            .headers
            .push(("x-forwarded-for".to_owned(), visitor.to_owned()));
        oauth_token(&request, loopback_peer(), &state).status
    };
    // Untrusted: a client-chosen header cannot mint a fresh budget.
    for attempt in 0..20 {
        assert_eq!(exchange(&format!("203.0.113.{attempt}")), 401);
    }
    assert_eq!(exchange("203.0.113.200"), 429);

    state.update_trust(|trust| trust.set_proxies(vec!["127.0.0.1".to_owned()]));
    for _ in 0..20 {
        // The entry nearest the proxy is the visitor; earlier ones are its claims.
        assert_eq!(exchange("198.51.100.99, 198.51.100.1"), 401);
    }
    assert_eq!(exchange("198.51.100.98, 198.51.100.1"), 429);
    assert_eq!(exchange("198.51.100.2"), 401);
}

fn allowed_origin(state: &ServerState, origin: &str, host: &str) -> (u16, Option<String>) {
    let mut request = get_with_host("/healthz", Some(host));
    request
        .headers
        .push(("origin".to_owned(), origin.to_owned()));
    let Dispatch::Respond(response) = dispatch(&request, loopback_peer(), state) else {
        panic!("unexpected upgrade");
    };
    let allowed = response
        .headers
        .iter()
        .find(|(name, _)| name == "Access-Control-Allow-Origin")
        .map(|(_, value)| value.clone());
    (response.status, allowed)
}

#[test]
fn only_listed_browser_origins_are_granted_cors() {
    let state = state();
    state.update_trust(|trust| {
        trust.set_published(vec!["https://host.tailnet-example.ts.net".to_owned()]);
        trust.set_app_origins(vec![
            "https://app.poracode.com".to_owned(),
            "http://192.168.1.5:5173/".to_owned(),
        ]);
        trust.set_relay_public_url("https://relay.example.com/s/server-1");
    });
    let host = "127.0.0.1:49152";
    for origin in [
        "https://app.poracode.com",
        "http://192.168.1.5:5173",
        "https://relay.example.com",
        "https://host.tailnet-example.ts.net",
        "http://localhost:3000",
        "capacitor://localhost",
        "chrome-extension://idhpcefbiobbcccipohielcldnhobcgm",
    ] {
        assert_eq!(
            allowed_origin(&state, origin, host),
            (200, Some(origin.to_owned())),
            "{origin}"
        );
    }
    for (origin, host) in [
        ("http://app.poracode.com", host),
        ("https://evil.app.poracode.com", host),
        ("https://app.poracode.com.evil.example", host),
        ("https://app.poracode.com:8443", host),
        ("https://relay.example.com.evil.example", host),
        ("https://other.tailnet-example.ts.net", host),
        // Naming the request's own Host earns nothing.
        ("http://203.0.113.5:49152", "203.0.113.5:49152"),
        ("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", host),
        ("chrome-extension://idhpcefbiobbcccipohielcldnhobcgm/", host),
    ] {
        assert_eq!(
            allowed_origin(&state, origin, host),
            (403, None),
            "{origin}"
        );
    }
}

#[test]
fn pinned_extension_origins_need_a_direct_loopback_peer() {
    let state = state();
    let mut request = get_with_host("/healthz", None);
    request.headers = vec![
        (
            "origin".to_owned(),
            "chrome-extension://idhpcefbiobbcccipohielcldnhobcgm".to_owned(),
        ),
        ("x-forwarded-for".to_owned(), "203.0.113.9".to_owned()),
    ];
    assert_eq!(status_for(&state, &request, loopback_peer()), 403);
    request.headers.pop();
    let remote: SocketAddr = "198.51.100.12:44321".parse().expect("remote peer");
    assert_eq!(status_for(&state, &request, remote), 403);
    assert_eq!(status_for(&state, &request, loopback_peer()), 200);
}

#[test]
fn a_wildcard_listener_holds_and_serves_its_loopback_port() {
    let server =
        Arc::new(HttpServer::bind_listener("0.0.0.0", 0, state(), None, true).expect("bind"));
    let port = server.local_addr().expect("address").port();
    // A second host must not be able to take this host's loopback traffic.
    let rival = std::net::TcpListener::bind(("127.0.0.1", port));
    assert_eq!(
        rival.expect_err("loopback is held").kind(),
        std::io::ErrorKind::AddrInUse
    );

    let shutdown = Arc::new(AtomicBool::new(false));
    let signal = Arc::new(crate::shutdown::ShutdownSignal::new());
    let serving = {
        let (server, shutdown, signal) = (
            Arc::clone(&server),
            Arc::clone(&shutdown),
            Arc::clone(&signal),
        );
        std::thread::spawn(move || server.serve_with_signal(&shutdown, &signal))
    };
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    stream
        .set_read_timeout(Some(std::time::Duration::from_secs(10)))
        .expect("timeout");
    write!(
        stream,
        "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    )
    .expect("send");
    let mut response = [0_u8; 15];
    stream.read_exact(&mut response).expect("response");
    assert_eq!(&response, b"HTTP/1.1 200 OK");
    signal.trigger();
    serving.join().expect("server thread");
}

/// Send `body` in `pieces`, pausing `gap` before each.
fn read_dripped_body(path: &str, pieces: usize, gap: Duration) -> HeadRead {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    let mut client = TcpStream::connect(addr).expect("connect");
    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().expect("accept");
        read_request_head(
            &mut Connection::from(stream),
            Duration::from_millis(400),
            None,
            &|_| Ok(()),
        )
    });
    let head = format!("POST {path} HTTP/1.1\r\nContent-Length: {pieces}\r\n\r\n");
    client.write_all(head.as_bytes()).expect("head");
    for _ in 0..pieces {
        std::thread::sleep(gap);
        if client.write_all(b"x").is_err() {
            break;
        }
    }
    server.join().expect("reader thread")
}

#[test]
fn only_a_progressing_upload_outlives_the_request_deadline() {
    // Ten pieces 80 ms apart take twice the 400 ms budget.
    let gap = Duration::from_millis(80);
    assert!(matches!(
        read_dripped_body("/api/files/attachment", 10, gap),
        HeadRead::Complete(..)
    ));
    assert!(matches!(
        read_dripped_body("/api/projects/command", 10, gap),
        HeadRead::TimedOut
    ));
    // A stalled upload still frees its handler.
    assert!(matches!(
        read_dripped_body("/api/files/attachment", 2, Duration::from_millis(900)),
        HeadRead::TimedOut
    ));
}

#[test]
fn the_mcp_app_sandbox_is_served_instead_of_the_web_app() {
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(dir.path().join("index.html"), "the app").expect("index");
    let state = state().with_web(Arc::new(StaticWeb::new(dir.path()).expect("web")));
    let csp = "%7B%22connectDomains%22%3A%5B%22https%3A%2F%2Fapi.example.com%22%5D%7D";
    let head = format!("GET /mcp-apps/sandbox/v1?csp={csp} HTTP/1.1\r\nHost: localhost\r\n\r\n");
    let request = parse_request(head.as_bytes(), Vec::new());
    let Dispatch::Respond(response) = dispatch(&request, loopback_peer(), &state) else {
        panic!("a response");
    };

    assert_eq!(response.status, 200);
    assert_eq!(response.cache_control.as_deref(), Some("no-store"));
    assert!(body_text(&response).contains("ui/notifications/sandbox-proxy-ready"));
    let policy = response
        .headers
        .iter()
        .find(|(name, _)| name == "Content-Security-Policy")
        .map(|(_, value)| value.as_str())
        .expect("policy");
    assert!(
        policy.contains("connect-src https://api.example.com"),
        "{policy}"
    );
}

#[test]
fn the_web_app_is_served_like_a_hosted_build() {
    let dir = tempfile::tempdir().expect("tempdir");
    let write = |name: &str, body: &str| {
        std::fs::write(dir.path().join(name), body).expect("web file");
    };
    std::fs::create_dir(dir.path().join("assets")).expect("assets");
    write(
        "index.html",
        "<html><head><script src=\"./assets/entry.js\"></script></head><body></body></html>",
    );
    write("assets/entry.js", &"x".repeat(4096));
    write("manifest.webmanifest", "{}");
    write(
        "service-worker.js",
        "const CACHE = '__PORACODE_BUILD_VERSION__';",
    );
    let state = state().with_web(Arc::new(StaticWeb::new(dir.path()).expect("web")));
    let get = |path: &str, headers: &[(&str, &str)]| {
        let mut request = get_with_host(path, None);
        request.headers = headers
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect();
        match dispatch(&request, loopback_peer(), &state) {
            Dispatch::Respond(response) => response,
            _ => panic!("unexpected upgrade"),
        }
    };
    let header = |response: &Response, name: &str| {
        response
            .headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.clone())
    };

    // A deep link must still find the assets at the root.
    let shell = get("/thread/abc", &[("accept", "text/html")]);
    assert_eq!(shell.status, 200);
    assert!(body_text(&shell).contains("src=\"/assets/entry.js\""));
    assert!(body_text(&shell).contains("name=\"poracode-build-asset-base\""));
    assert_eq!(shell.cache_control.as_deref(), Some("no-cache"));

    let asset = get("/assets/entry.js", &[("accept-encoding", "gzip")]);
    assert_eq!(
        asset.cache_control.as_deref(),
        Some("public, max-age=31536000, immutable")
    );
    assert_eq!(header(&asset, "content-encoding").as_deref(), Some("gzip"));
    assert!(asset.body.len() < 4096);
    assert_eq!(
        asset.content_length.unwrap_or(asset.body.len()),
        asset.body.len()
    );

    let ranged = get("/assets/entry.js", &[("range", "bytes=0-9")]);
    assert_eq!(ranged.status, 206);
    assert_eq!(ranged.body, b"xxxxxxxxxx");
    assert_eq!(
        header(&ranged, "content-range").as_deref(),
        Some("bytes 0-9/4096")
    );

    // An unfinalized worker would never invalidate its cache.
    assert_eq!(get("/service-worker.js", &[]).status, 404);
    assert_eq!(get("/manifest.webmanifest", &[]).status, 200);
}

/// Stream an 8 MiB file under a grant, let `cut` act after the first byte, and
/// return the body bytes the client received.
fn guarded_download(
    deadline_ms: u64,
    cut: impl FnOnce(&crate::forward_registry::ForwardLifetime),
) -> usize {
    const LENGTH: usize = 8 * 1024 * 1024;
    let mut file = tempfile::tempfile().expect("file");
    file.set_len(LENGTH as u64).expect("size");
    std::io::Seek::rewind(&mut file).expect("rewind");
    let lifetime = crate::forward_registry::ForwardLifetime::new(0, None);
    let response = Response {
        status: 200,
        content_type: "video/mp4".to_owned(),
        body: Vec::new(),
        file: Some(std::sync::Arc::new(crate::http_v3::ResponseFile {
            file,
            guard: Some(crate::http_v3::MediaStreamGuard {
                lifetime: lifetime.clone(),
                deadline_ms: std::sync::Arc::new(AtomicU64::new(deadline_ms)),
            }),
        })),
        content_length: Some(LENGTH),
        cache_control: None,
        headers: Vec::new(),
    };
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let mut client = TcpStream::connect(listener.local_addr().expect("addr")).expect("connect");
    let (server, _) = listener.accept().expect("accept");
    let writer = std::thread::spawn(move || {
        let _ = send_response(&mut Connection::from(server), &response, "GET", false);
    });
    let mut head = Vec::new();
    let mut byte = [0_u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        client.read_exact(&mut byte).expect("head");
        head.push(byte[0]);
    }
    let mut received = 0;
    if client.read(&mut byte).is_ok_and(|count| count == 1) {
        received = 1;
        cut(&lifetime);
        let mut chunk = vec![0; 64 * 1024];
        while let Ok(count @ 1..) = client.read(&mut chunk) {
            received += count;
        }
    }
    writer.join().expect("writer");
    received
}

#[test]
fn a_media_stream_ends_with_its_grant() {
    assert_eq!(guarded_download(u64::MAX, |_| {}), 8 * 1024 * 1024);
    assert!(guarded_download(u64::MAX, |lifetime| lifetime.revoke()) < 8 * 1024 * 1024);
    assert_eq!(guarded_download(0, |_| {}), 0);
}

#[test]
fn one_client_cannot_hold_every_socket_or_request_slot() {
    let (_dir, state, auth, access) = state_with_auth();
    let upgrade = || {
        let (ticket, _) = auth.issue_ws_ticket(&access).expect("ticket");
        dispatch_ws(&state, &ws_request(&ticket, &[]))
    };
    let mut held: Vec<_> = (0..principal::MAX_SOCKETS_PER_PRINCIPAL)
        .map(|_| upgrade())
        .collect();
    assert!(
        held.iter()
            .all(|upgrade| matches!(upgrade, Dispatch::Upgrade { .. }))
    );
    assert!(matches!(upgrade(), Dispatch::Respond(response) if response.status == 429));
    held.pop();
    assert!(matches!(upgrade(), Dispatch::Upgrade { .. }));

    // Requests still running for this client fill its share.
    let mut running = Vec::new();
    while let Ok(Some(lease)) =
        principal::admit(&v1_request("GET", "/api/projects", &access), &state)
    {
        running.push(lease);
        assert!(running.len() < 200);
    }
    let status = |request: &Request| match dispatch(request, loopback_peer(), &state) {
        Dispatch::Respond(response) => response.status,
        _ => 0,
    };
    assert_eq!(status(&v1_request("GET", "/api/projects", &access)), 429);
    assert_ne!(
        status(&v1_request("POST", "/api/threads/t1/interrupt", &access)),
        429
    );
    drop(running);
    assert_ne!(status(&v1_request("GET", "/api/projects", &access)), 429);
}

#[test]
fn old_web_client_paths_redirect_to_the_root() {
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(dir.path().join("index.html"), "the app").expect("index");
    let state = state().with_web(Arc::new(StaticWeb::new(dir.path()).expect("web")));
    let get = |target: &str| {
        let head = format!("GET {target} HTTP/1.1\r\nHost: localhost\r\n\r\n");
        let request = parse_request(head.as_bytes(), Vec::new());
        let Dispatch::Respond(response) = dispatch(&request, loopback_peer(), &state) else {
            panic!("a response");
        };
        let location = response
            .headers
            .iter()
            .find(|(name, _)| name == "location")
            .map(|(_, value)| value.clone());
        (response.status, location)
    };

    for (path, location) in [
        ("/mobile.html", "/"),
        ("/mobile.html?", "/"),
        ("/pair?host=a%20b&v=1", "/?host=a%20b&v=1"),
        ("/app", "/"),
        ("/app/thread/1", "/"),
        ("/desktop/", "/"),
    ] {
        assert_eq!(get(path), (308, Some(location.to_owned())), "{path}");
    }
    for path in ["/", "/applications", "/pairing", "/api/app"] {
        assert_ne!(get(path).0, 308, "{path}");
    }
}
