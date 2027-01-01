use super::*;
use crate::auth::{AuthStore, PAIRING_TTL_MS, PairingOptions};
use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::http_v3::dispatch_v3_api;
use flate2::Compression;
use flate2::write::GzEncoder;

#[test]
fn operation_leases_bound_each_direction_and_serialize_commits() {
    let temp = tempfile::tempdir().expect("tempdir");
    let base = temp.path();
    let mut exports = Vec::new();
    for index in 0..MAX_ACTIVE_PER_DIRECTION {
        exports.push(
            acquire_operation(
                base,
                Direction::Export,
                &format!("export-{index}"),
                true,
                None,
            )
            .expect("export lease"),
        );
    }
    assert!(
        matches!(acquire_operation(base, Direction::Export, "extra", true, None), Err(response) if response.status == 429)
    );
    let commit = acquire_operation(base, Direction::Import, "import-1", true, Some("thread-1"))
        .expect("commit lease");
    assert!(
        matches!(acquire_operation(base, Direction::Import, "import-1", false, None), Err(response) if response.status == 409)
    );
    assert!(
        matches!(acquire_operation(base, Direction::Import, "import-2", false, Some("thread-1")), Err(response) if response.status == 409)
    );
    let other = acquire_operation(base, Direction::Import, "import-2", true, Some("thread-2"))
        .expect("other lease");
    drop(commit);
    assert!(
        acquire_operation(base, Direction::Import, "import-1", false, Some("thread-1")).is_ok()
    );
    drop(other);
    drop(exports);
    assert!(acquire_operation(base, Direction::Export, "extra", true, None).is_ok());
}

fn make_gzip_items(items_json: &str) -> Vec<u8> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(items_json.as_bytes()).expect("gz");
    enc.finish().expect("finish")
}

fn make_header(thread_id: &str, attachments: Value, git: Value) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("createdAt".to_owned(), json!("2026-01-01T00:00:00.000Z"));
    m.insert(
        "source".to_owned(),
        json!({ "hostId": "src-host", "hostLabel": "Source" }),
    );
    m.insert(
        "thread".to_owned(),
        json!({
            "id": thread_id,
            "title": "Transfer Thread",
            "agentKind": "claude",
            "config": {},
            "presentationMode": "gui",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "starred": false,
        }),
    );
    m.insert(
        "transcript".to_owned(),
        json!({
            "throughItemId": "item-1",
            "turns": [],
        }),
    );
    m.insert("git".to_owned(), git);
    m.insert("attachments".to_owned(), attachments);
    m
}

fn auth_headers(auth: &AuthStore) -> Vec<(String, String)> {
    let (pairing, _, _) = auth
        .mint_pairing_with_options(
            PairingOptions {
                scopes: vec!["session:operate".to_owned()],
                label: None,
                ttl_ms: PAIRING_TTL_MS,
                ephemeral: false,
                session_ttl_ms: None,
            },
            false,
        )
        .expect("mint");
    let tok = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange")["accessToken"]
        .as_str()
        .expect("token")
        .to_owned();
    vec![
        ("authorization".to_owned(), format!("Bearer {tok}")),
        (
            crate::http_v3::REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ]
}

#[test]
fn pctxfr01_roundtrip_and_tamper_rejection() {
    let dir = tempfile::tempdir().expect("tempdir");
    let pkg_path = dir.path().join("test.pkg");
    let gz = make_gzip_items(
        r#"[{"id":"item-1","type":"user_message","state":"completed","payload":{"content":[{"kind":"text","text":"hello"}]},"streams":{}}]"#,
    );
    let hdr = make_header("t-src", json!([]), Value::Null);
    let written = write_thread_transfer_package(
        &pkg_path,
        hdr,
        &[PackagePartInput {
            name: "items",
            source: PackagePartSource::Bytes(&gz),
        }],
    )
    .expect("write pkg");

    let opened = open_thread_transfer_package(&pkg_path).expect("open pkg");
    let read_gz = opened.read_part("items", 1024 * 1024).expect("read part");
    assert_eq!(read_gz, gz);
    assert_eq!(sha256_file(&pkg_path).expect("sha"), written.sha256);

    // Corrupt the last byte in the part payload -> read_part must fail SHA check.
    let mut bytes = fs::read(&pkg_path).expect("read raw");
    let last = bytes.len() - 1;
    bytes[last] ^= 0xff;
    fs::write(&pkg_path, &bytes).expect("write tampered");
    let tampered = open_thread_transfer_package(&pkg_path).expect("header still valid");
    let err = tampered
        .read_part("items", 1024 * 1024)
        .expect_err("corrupt part must fail");
    assert!(err.contains("corrupt"), "err: {err}");
}

#[test]
fn export_refuses_missing_owned_attachments_and_ignores_external_paths() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("attachments");
    fs::create_dir(&root).unwrap();
    let missing = root.join("missing").to_string_lossy().into_owned();
    assert!(collect_owned_attachments(&[missing], &root).is_err());
    assert!(
        collect_owned_attachments(&["unrelated".to_owned()], &root)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn duplicate_attachment_references_are_refused_when_opening_the_package() {
    let dir = tempfile::tempdir().expect("tempdir");
    for (index, (part, source)) in [
        ("attachment-0", "old"),
        ("attachment-1", "old"),
        ("attachment-0", "other"),
    ]
    .into_iter()
    .enumerate()
    {
        let path = dir.path().join(index.to_string());
        let header = make_header(
            "thread",
            json!([
                {"part":"attachment-0","sourcePath":"old","fileName":"one"},
                {"part":part,"sourcePath":source,"fileName":"two"}
            ]),
            Value::Null,
        );
        let parts = ["attachment-0", "attachment-1"].map(|name| PackagePartInput {
            name,
            source: PackagePartSource::Bytes(b"data"),
        });
        write_thread_transfer_package(&path, header, &parts).expect("package");
        assert!(open_thread_transfer_package(&path).is_err());
    }
}

#[test]
fn chunked_upload_whole_package_sha_commit_idempotent_replay_and_rollback() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = Arc::new(EventBus::new());
    let headers = auth_headers(&auth);

    let proj_dir = dir.path().join("proj-a");
    fs::create_dir_all(&proj_dir).expect("mkdir proj");
    db.upsert_project(
        &json!({
            "id": "proj-1",
            "name": "Proj A",
            "location": { "kind": "posix", "path": proj_dir.to_string_lossy() },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("upsert project");

    let ctx = V3DispatchContext {
        owner_generation: "gen-1",
        desktop_id: "desk-1",
        host_label: "TargetHost",
        host_mode: "desktop",
        app_version: "1.0.0",
        http_base_url: "http://127.0.0.1:8080",
        ws_base_url: "ws://127.0.0.1:8080/ws",
        direct_loopback_peer: true,
        db: Some(&db),
        auth: Some(&auth),
        events: &events,
        native_supervisor: None,
        supervisor_bridge: None,
        supervisor_sessions: None,
        provider_dispatcher: None,
        settings: None,
        base_dir: Some(dir.path()),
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
        forwards: None,
        environments: None,
        computer_use: None,
    };

    let items_gz = make_gzip_items(
        r#"[{"id":"item-1","type":"user_message","state":"completed","payload":{"content":[{"kind":"text","text":"moved msg"},{"kind":"file","path":"/old/att.txt","name":"att.txt"}]},"streams":{}}]"#,
    );
    let pkg_file = dir.path().join("built.pkg");
    let att_data = b"attachment-payload";
    let written = write_thread_transfer_package(
        &pkg_file,
        make_header(
            "src-thread-1",
            json!([{
                "part": "attachment-0",
                "fileName": "att.txt",
                "sourcePath": "/old/att.txt"
            }]),
            Value::Null,
        ),
        &[
            PackagePartInput {
                name: "items",
                source: PackagePartSource::Bytes(&items_gz),
            },
            PackagePartInput {
                name: "attachment-0",
                source: PackagePartSource::Bytes(att_data),
            },
        ],
    )
    .expect("build pkg");
    let full_bytes = fs::read(&pkg_file).expect("read pkg");
    assert!(full_bytes.len() > 20);
    let mid = full_bytes.len() / 2;

    // Multi-chunk upload passing WHOLE-PACKAGE sha256 on each chunk (per contract).
    let transfer_id = "transfer-alpha-01";
    let path_c1 = format!("/api/thread-transfers/{transfer_id}/package");
    let oversized = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: &path_c1,
            query: &[
                ("offset".into(), "0".into()),
                ("total".into(), "1".into()),
                ("sha256".into(), written.sha256.clone()),
            ],
            headers: &headers,
            body: &full_bytes[..mid],
        },
        &ctx,
    )
    .expect("oversized first chunk");
    assert_eq!(oversized.status, 409);
    assert!(
        manager_for(dir.path())
            .lock()
            .expect("lock")
            .imports
            .is_empty()
    );
    let r1 = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: &path_c1,
            query: &[
                ("offset".to_owned(), "0".to_owned()),
                ("total".to_owned(), written.byte_length.to_string()),
                ("sha256".to_owned(), written.sha256.clone()),
            ],
            headers: &headers,
            body: &full_bytes[..mid],
        },
        &ctx,
    )
    .expect("chunk 1");
    assert_eq!(r1.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&r1.body).expect("json")["received"],
        mid as u64
    );

    for (offset, bytes, expected) in [
        (0, &full_bytes[..mid], 200),
        (0, b"zzzz".as_slice(), 409),
        (3, &full_bytes[3..7], 200),
        (3, b"zzzz".as_slice(), 409),
    ] {
        let replay = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: &path_c1,
                query: &[
                    ("offset".into(), offset.to_string()),
                    ("total".into(), written.byte_length.to_string()),
                    ("sha256".into(), written.sha256.clone()),
                ],
                headers: &headers,
                body: bytes,
            },
            &ctx,
        )
        .expect("replay");
        assert_eq!(replay.status, expected);
    }

    let r2 = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: &format!("/api/thread-transfers/{transfer_id}/package"),
            query: &[
                ("offset".to_owned(), mid.to_string()),
                ("total".to_owned(), written.byte_length.to_string()),
                ("sha256".to_owned(), written.sha256.clone()),
            ],
            headers: &headers,
            body: &full_bytes[mid..],
        },
        &ctx,
    )
    .expect("chunk 2");
    assert_eq!(r2.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&r2.body).expect("json")["received"],
        written.byte_length
    );

    let commit_body = serde_json::to_vec(&json!({
        "kind": "commit",
        "transferId": transfer_id,
        "threadId": "dest-thread-1",
        "projectId": "proj-1",
        "byteLength": written.byte_length,
        "sha256": written.sha256,
    }))
    .expect("commit body");
    let committed = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/thread-transfers/command",
            query: &[],
            headers: &headers,
            body: &commit_body,
        },
        &ctx,
    )
    .expect("commit");
    assert_eq!(
        committed.status,
        200,
        "commit body: {}",
        String::from_utf8_lossy(&committed.body)
    );
    let commit_json: Value = serde_json::from_slice(&committed.body).expect("json");
    assert_eq!(commit_json["kind"], "commit");
    assert_eq!(commit_json["replayed"], false);
    assert_eq!(commit_json["thread"]["id"], "dest-thread-1");
    assert!(db.thread_exists("dest-thread-1"));

    // Replay of same commit returns replayed: true cleanly.
    let replayed = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/thread-transfers/command",
            query: &[],
            headers: &headers,
            body: &commit_body,
        },
        &ctx,
    )
    .expect("replay");
    assert_eq!(replayed.status, 200);
    let replay_json: Value = serde_json::from_slice(&replayed.body).expect("json");
    assert_eq!(replay_json["replayed"], true);

    let mut mismatched: Value = serde_json::from_slice(&commit_body).expect("commit json");
    mismatched["sha256"] = json!("a".repeat(64));
    let mismatched = serde_json::to_vec(&mismatched).expect("mismatched commit");
    let rejected = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/thread-transfers/command",
            query: &[],
            headers: &headers,
            body: &mismatched,
        },
        &ctx,
    )
    .expect("mismatched replay");
    assert_eq!(rejected.status, 409);

    // Corrupt package sha on a second transfer aborts cleanly with 400 and abort cleans up.
    let bad_id = "transfer-badsha-02";
    let _ = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: &format!("/api/thread-transfers/{bad_id}/package"),
            query: &[
                ("offset".to_owned(), "0".to_owned()),
                ("total".to_owned(), full_bytes.len().to_string()),
                ("sha256".to_owned(), "a".repeat(64)),
            ],
            headers: &headers,
            body: &full_bytes,
        },
        &ctx,
    )
    .expect("upload bad");
    let bad_commit = serde_json::to_vec(&json!({
        "kind": "commit",
        "transferId": bad_id,
        "threadId": "dest-thread-2",
        "projectId": "proj-1",
        "byteLength": full_bytes.len(),
        "sha256": "a".repeat(64),
    }))
    .expect("bad commit");
    let bad_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/thread-transfers/command",
            query: &[],
            headers: &headers,
            body: &bad_commit,
        },
        &ctx,
    )
    .expect("bad commit resp");
    assert_eq!(bad_resp.status, 400);
    assert!(!db.thread_exists("dest-thread-2"));

    let abort_body = serde_json::to_vec(&json!({
        "kind": "abort",
        "transferId": bad_id,
    }))
    .expect("abort");
    let abort_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/thread-transfers/command",
            query: &[],
            headers: &headers,
            body: &abort_body,
        },
        &ctx,
    )
    .expect("abort");
    assert_eq!(abort_resp.status, 200);

    // Now describe, plan, export, chunked read, and release dest-thread-1.
    let desc_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/thread-transfers/command",
            query: &[],
            headers: &headers,
            body: &serde_json::to_vec(&json!({ "kind": "describe", "threadId": "dest-thread-1" }))
                .unwrap(),
        },
        &ctx,
    )
    .expect("describe");
    assert_eq!(desc_resp.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&desc_resp.body).unwrap()["source"]["threadId"],
        "dest-thread-1"
    );

    let export_id = "transfer-export-03";
    let unavailable = cmd_export(
        &ctx,
        &json!({"transferId": export_id, "threadId": "dest-thread-1"}),
    );
    assert_eq!(unavailable.status, 503);
    let supervisor = crate::native_supervisor::NativeSupervisor::new_direct(
        dir.path().join("home"),
        Arc::clone(&db),
        Arc::clone(&events),
        Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(Arc::clone(&db))),
        Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
    );
    let ctx = V3DispatchContext {
        native_supervisor: Some(&supervisor),
        ..ctx
    };
    let export_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/thread-transfers/command",
            query: &[],
            headers: &headers,
            body: &serde_json::to_vec(&json!({
                "kind": "export",
                "transferId": export_id,
                "threadId": "dest-thread-1",
                "haves": [],
            }))
            .unwrap(),
        },
        &ctx,
    )
    .expect("export");
    assert_eq!(
        export_resp.status,
        200,
        "export body: {}",
        String::from_utf8_lossy(&export_resp.body)
    );
    let export_json: Value = serde_json::from_slice(&export_resp.body).unwrap();
    let exported_len = export_json["byteLength"].as_u64().unwrap();
    assert!(exported_len > 12);

    let read_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/thread-transfers/command",
            query: &[],
            headers: &headers,
            body: &serde_json::to_vec(&json!({
                "kind": "read",
                "transferId": export_id,
                "offset": 0,
                "length": 8,
            }))
            .unwrap(),
        },
        &ctx,
    )
    .expect("read");
    assert_eq!(read_resp.status, 200);
    let read_json: Value = serde_json::from_slice(&read_resp.body).unwrap();
    assert_eq!(
        STANDARD
            .decode(read_json["data"].as_str().unwrap())
            .unwrap(),
        b"PCTXFR01"
    );

    let release_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/thread-transfers/command",
            query: &[],
            headers: &headers,
            body: &serde_json::to_vec(&json!({ "kind": "release", "transferId": export_id }))
                .unwrap(),
        },
        &ctx,
    )
    .expect("release");
    assert_eq!(release_resp.status, 200);
}

#[test]
fn a_moved_worktree_goes_where_the_target_project_keeps_them() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = Arc::new(EventBus::new());
    let headers = auth_headers(&auth);

    let repo = dir.path().join("repo");
    fs::create_dir_all(&repo).expect("repo");
    let git = |args: &[&str]| {
        let mut command = std::process::Command::new("git");
        command.args(args).current_dir(&repo);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt as _;
            command.creation_flags(0x0800_0000);
        }
        let output = command.output().expect("git");
        assert!(output.status.success(), "git {args:?}");
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    };
    git(&["init", "-q", "-b", "main"]);
    git(&["config", "user.name", "Test User"]);
    git(&["config", "user.email", "test@example.com"]);
    fs::write(repo.join("README.md"), "hello\n").expect("file");
    git(&["add", "."]);
    git(&["commit", "-q", "-m", "initial"]);
    let head = git(&["rev-parse", "HEAD"]);

    let trees = dir.path().join("my-trees");
    db.upsert_project(
        &json!({
            "id": "proj-1",
            "name": "Proj",
            "location": { "kind": "posix", "path": repo.to_string_lossy() },
            "worktreeLocation": { "mode": "global", "basePath": trees.to_string_lossy() },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("project");

    let items = make_gzip_items(
        r#"[{"id":"item-1","type":"user_message","state":"completed","payload":{"content":[]},"streams":{}}]"#,
    );
    let pkg_file = dir.path().join("built.pkg");
    let written = write_thread_transfer_package(
        &pkg_file,
        make_header(
            "src-thread-1",
            json!([]),
            json!({ "branch": "moved", "head": head, "worktreeCommit": head,
                    "basis": [head], "changedFiles": 0, "bundle": false }),
        ),
        &[PackagePartInput {
            name: "items",
            source: PackagePartSource::Bytes(&items),
        }],
    )
    .expect("package");
    let bytes = fs::read(&pkg_file).expect("read");

    let supervisor = crate::native_supervisor::NativeSupervisor::new_direct(
        dir.path().join("host"),
        Arc::clone(&db),
        Arc::clone(&events),
        Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(Arc::clone(&db))),
        Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
    );
    let ctx = V3DispatchContext {
        owner_generation: "gen-1",
        desktop_id: "desk-1",
        host_label: "TargetHost",
        host_mode: "desktop",
        app_version: "1.0.0",
        http_base_url: "http://127.0.0.1:8080",
        ws_base_url: "ws://127.0.0.1:8080/ws",
        direct_loopback_peer: true,
        db: Some(&db),
        auth: Some(&auth),
        events: &events,
        native_supervisor: Some(&supervisor),
        supervisor_bridge: None,
        supervisor_sessions: None,
        provider_dispatcher: None,
        settings: None,
        base_dir: Some(dir.path()),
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
        forwards: None,
        environments: None,
        computer_use: None,
    };
    let uploaded = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/thread-transfers/transfer-place-01/package",
            query: &[
                ("offset".to_owned(), "0".to_owned()),
                ("total".to_owned(), written.byte_length.to_string()),
                ("sha256".to_owned(), written.sha256.clone()),
            ],
            headers: &headers,
            body: &bytes,
        },
        &ctx,
    )
    .expect("upload");
    assert_eq!(uploaded.status, 200);
    let body = serde_json::to_vec(&json!({
        "kind": "commit",
        "transferId": "transfer-place-01",
        "threadId": "dest-thread-9",
        "projectId": "proj-1",
        "byteLength": written.byte_length,
        "sha256": written.sha256,
    }))
    .expect("body");
    let committed = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/thread-transfers/command",
            query: &[],
            headers: &headers,
            body: &body,
        },
        &ctx,
    )
    .expect("commit");
    let text = String::from_utf8_lossy(&committed.body).into_owned();
    assert_eq!(committed.status, 200, "{text}");
    let result: Value = serde_json::from_slice(&committed.body).expect("json");
    let path = std::path::PathBuf::from(result["worktreePath"].as_str().expect("worktree"));
    assert!(path.starts_with(&trees), "{path:?}");
}

#[test]
fn staging_left_by_exited_hosts_is_removed_on_first_use() {
    let dir = tempfile::tempdir().expect("tempdir");
    let parent = dir.path().join("cache").join("thread-transfers");
    // No platform hands out this process id.
    let dead = parent.join("2147483646-gone").join("exports");
    let live = parent.join(format!("{}-other", std::process::id()));
    fs::create_dir_all(&dead).expect("dead");
    fs::create_dir_all(&live).expect("live");
    fs::write(dead.join("package.bin"), b"transcript").expect("package");
    let _ = manager_for(dir.path());
    assert!(!parent.join("2147483646-gone").exists());
    assert!(live.exists());
}

/// A refused move carries the code clients translate, and never a status that
/// reads as "may have happened".
#[test]
fn git_refusals_are_definite_and_carry_their_codes() {
    use crate::native_supervisor::git_workspace as git;
    let bridge = |message: &str| V3Response::error(502, "supervisor_bridge_error", message);
    let read = |response: V3Response| {
        let body: Value = serde_json::from_slice(&response.body).expect("json");
        (
            response.status,
            body["error"]["code"].as_str().expect("code").to_owned(),
            body["error"]["message"]
                .as_str()
                .expect("message")
                .to_owned(),
        )
    };
    for (text, code) in [
        (
            git::TRANSFER_HISTORY_MISSING,
            "thread_transfer_history_missing",
        ),
        (
            git::TRANSFER_TARGET_NOT_GIT,
            "thread_transfer_target_not_git",
        ),
        (git::TRANSFER_NO_COMMITS, "thread_transfer_no_commits"),
        (
            git::TRANSFER_UNSUPPORTED_LOCATION,
            "thread_transfer_unsupported_location",
        ),
        (
            git::TRANSFER_BRANCH_INVALID,
            "thread_transfer_branch_invalid",
        ),
    ] {
        assert_eq!(
            read(git_refusal(bridge(text))),
            (409, code.to_owned(), text.to_owned())
        );
    }
    assert_eq!(
        read(git_refusal(bridge("fatal: disk full"))).1,
        "thread_transfer_failed"
    );
    assert_eq!(read(git_refusal(bridge("fatal: disk full"))).0, 422);
    // A bridge that never answered, and a busy host, keep their own status.
    let lost = bridge("Supervisor request failed: connection closed");
    assert_eq!(read(git_refusal(lost)).0, 502);
    let busy = V3Response::error(503, "git_admission_queue_full", "full");
    assert_eq!(read(git_refusal(busy)).0, 503);
    assert_eq!(
        read(import_refusal("thread-exists", "x")).1,
        "thread_already_exists"
    );
    assert_eq!(
        read(import_refusal("invalid-package", "x")).1,
        "thread_transfer_invalid_package"
    );
}

#[test]
fn a_moved_thread_keeps_a_crew_only_under_an_agent_that_can_lead_it() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db"));
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = Arc::new(EventBus::new());
    let headers = auth_headers(&auth);
    let project = dir.path().join("proj");
    fs::create_dir_all(&project).expect("project");
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    db.upsert_project(
        &json!({
            "id": "proj-1",
            "name": "Proj",
            "location": { "kind": kind, "path": project.to_string_lossy() },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("upsert project");
    let home = dir.path().join("home");
    // Chat overrides the agent's own declaration, as detection reports it.
    let detected = |agent: &str, chat_scope: &str| {
        json!({"kind": agent, "label": agent, "installed": true, "authState": "authenticated",
            "capabilities": {"mcpScope": {"gui": "launch", "terminal": "launch"},
                "presentationCapabilities": {"gui": {"mcpScope": {"gui": chat_scope}}}}})
    };
    use crate::native_supervisor::detection::status_cache::write_status_cache_atomic;
    assert!(write_status_cache_atomic(
        &home,
        &[detected("cannot", "none"), detected("can", "launch")],
        &[],
    ));
    let supervisor = crate::native_supervisor::NativeSupervisor::new_direct(
        home,
        Arc::clone(&db),
        Arc::clone(&events),
        Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(Arc::clone(&db))),
        Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
    );
    let ctx = V3DispatchContext {
        owner_generation: "gen-1",
        desktop_id: "desk-1",
        host_label: "TargetHost",
        host_mode: "desktop",
        app_version: "1.0.0",
        http_base_url: "http://127.0.0.1:8080",
        ws_base_url: "ws://127.0.0.1:8080/ws",
        direct_loopback_peer: true,
        db: Some(&db),
        auth: Some(&auth),
        events: &events,
        native_supervisor: Some(&supervisor),
        supervisor_bridge: None,
        supervisor_sessions: None,
        provider_dispatcher: None,
        settings: None,
        base_dir: Some(dir.path()),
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
        forwards: None,
        environments: None,
        computer_use: None,
    };
    let items_gz = make_gzip_items(
        r#"[{"id":"item-1","type":"user_message","state":"completed","payload":{"content":[{"kind":"text","text":"moved"}]},"streams":{}}]"#,
    );
    let package = dir.path().join("crew.pkg");
    let written = write_thread_transfer_package(
        &package,
        make_header("src-thread", json!([]), Value::Null),
        &[PackagePartInput {
            name: "items",
            source: PackagePartSource::Bytes(&items_gz),
        }],
    )
    .expect("build package");
    let bytes = fs::read(&package).expect("read package");
    let crew = json!({"version": 1, "policy": "crew-first", "roles": [{"id": "build",
        "label": "Build", "selection": {"agentKind": "can", "model": "m"}}]});

    for (agent, keeps) in [("cannot", false), ("can", true), ("undetected", true)] {
        let transfer_id = format!("transfer-crew-{agent}");
        let thread_id = format!("moved-{agent}");
        let uploaded = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: &format!("/api/thread-transfers/{transfer_id}/package"),
                query: &[
                    ("offset".to_owned(), "0".to_owned()),
                    ("total".to_owned(), written.byte_length.to_string()),
                    ("sha256".to_owned(), written.sha256.clone()),
                ],
                headers: &headers,
                body: &bytes,
            },
            &ctx,
        )
        .expect("upload");
        assert_eq!(uploaded.status, 200);
        let commit = serde_json::to_vec(&json!({
            "kind": "commit",
            "transferId": transfer_id,
            "threadId": thread_id,
            "projectId": "proj-1",
            "byteLength": written.byte_length,
            "sha256": written.sha256,
            "agent": {"kind": agent, "config": {"model": "m", "crew": crew}},
        }))
        .expect("commit body");
        let committed = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/thread-transfers/command",
                query: &[],
                headers: &headers,
                body: &commit,
            },
            &ctx,
        )
        .expect("commit");
        assert_eq!(
            committed.status,
            200,
            "{}",
            String::from_utf8_lossy(&committed.body)
        );
        let saved = db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .expect("thread");
        assert_eq!(saved["config"]["model"], "m", "{agent}");
        assert_eq!(!saved["config"]["crew"].is_null(), keeps, "{agent}");
    }
}
