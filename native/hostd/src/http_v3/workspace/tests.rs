#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;
use crate::auth::{AuthStore, OPERATOR_SCOPES};
use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::http_v3::{REMOTE_COMMAND_ID_HEADER, REMOTE_PROTOCOL_VERSION_HEADER, dispatch_v3_api};

#[test]
fn local_editor_read_respects_size_and_encoding() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let read = |path: &str| {
        super::try_read_local_project_file(&json!({
            "projectLocation": { "kind": "posix", "path": tmp.path().to_string_lossy() },
            "path": path
        }))
    };

    std::fs::write(tmp.path().join("text.txt"), b"\xef\xbb\xbfhello\r\nworld").expect("write text");
    let text = read("text.txt").expect("read text");
    assert_eq!(text["content"], json!("hello\r\nworld"));
    assert_eq!(text["lineEnding"], json!("crlf"));
    assert_eq!(text["hasBom"], json!(true));

    std::fs::write(tmp.path().join("binary.txt"), b"a\0b").expect("write binary");
    std::fs::write(tmp.path().join("invalid.txt"), [0xff]).expect("write invalid");
    std::fs::write(tmp.path().join("image.png"), b"text").expect("write media");
    assert!(read("binary.txt").is_none());
    assert!(read("invalid.txt").is_none());
    assert!(read("image.png").is_none());

    let file = std::fs::File::create(tmp.path().join("large.txt")).expect("create large");
    file.set_len(1_000_001).expect("size large");
    let large = read("large.txt").expect("read large metadata");
    assert_eq!(large["status"], json!("too_large"));
    assert_eq!(large["sizeBytes"], json!(1_000_001));
    assert!(large.get("content").is_none());
}

#[test]
fn project_commands_reorder_via_catalog_intent_and_read_local_file() {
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

    let repo_a = tmp.path().join("repo-a");
    let repo_b = tmp.path().join("repo-b");
    std::fs::create_dir_all(&repo_a).expect("mkdir a");
    std::fs::create_dir_all(&repo_b).expect("mkdir b");
    std::fs::File::create(repo_a.join("big.txt"))
        .expect("create big file")
        .set_len(20 * 1024 * 1024)
        .expect("size big file");
    let large_payload = json!({
        "projectLocation": { "kind": "posix", "path": repo_a.to_string_lossy() },
        "path": "big.txt"
    });
    let large = super::try_read_local_project_file(&large_payload).expect("large metadata");
    assert_eq!(large["status"], json!("too_large"));
    assert_eq!(large["sizeBytes"], json!(20 * 1024 * 1024));

    db.upsert_project(
        &json!({
            "id": "p1",
            "name": "A",
            "location": { "kind": "posix", "path": repo_a.to_string_lossy() },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("p1");
    db.upsert_project(
        &json!({
            "id": "p2",
            "name": "B",
            "location": { "kind": "posix", "path": repo_b.to_string_lossy() },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        1,
        &events,
    )
    .expect("p2");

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

    let (_, rx) = events.subscribe();
    let headers = vec![
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
        (REMOTE_COMMAND_ID_HEADER.to_owned(), "reorder-1".to_owned()),
    ];
    let reorder_body = serde_json::to_vec(&json!({
        "kind": "reorder",
        "projectId": "p2",
        "targetProjectId": "p1",
        "placement": "before"
    }))
    .expect("body");
    let resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/projects/command",
            query: &[],
            headers: &headers,
            body: &reorder_body,
        },
        &ctx,
    )
    .expect("matched reorder");
    assert_eq!(resp.status, 200);
    let parsed: Value = serde_json::from_slice(&resp.body).expect("json");
    assert_eq!(parsed["ok"], json!(true));
    let mut saw_projects_changed = false;
    while let Ok((_, raw)) = rx.try_recv() {
        if raw.contains("remote-projects-changed") {
            saw_projects_changed = true;
        }
    }
    assert!(saw_projects_changed);

    // Local editor reads return size metadata directly without the supervisor bridge.
    let proc_headers = vec![
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    let proc_body = serde_json::to_vec(&json!({
        "procedure": "readProjectFile",
        "payload": {
            "projectLocation": { "kind": "posix", "path": repo_a.to_string_lossy() },
            "path": "big.txt"
        }
    }))
    .expect("proc body");
    let file_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/git/call",
            query: &[],
            headers: &proc_headers,
            body: &proc_body,
        },
        &ctx,
    )
    .expect("matched proc");
    assert_eq!(file_resp.status, 200);
    let file_json: Value = serde_json::from_slice(&file_resp.body).expect("file json");
    assert_eq!(file_json["result"]["status"], json!("too_large"));
    assert_eq!(file_json["result"]["sizeBytes"], json!(20 * 1024 * 1024));
    assert!(file_json["result"].get("content").is_none());
}

#[test]
fn schedules_command_create_without_id_update_and_delete() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (durable, _lease) = crate::durable::tests::test_services(tmp.path());
    let (db, events) = crate::durable::tests::shared_state(&durable);
    let auth = AuthStore::open(&tmp.path().join("auth.json"));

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
        durable: Some(&durable),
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

    // 1. Create schedule with no id -> server assigns UUID, timestamps, nextRunAt
    let create_body = serde_json::to_vec(&json!({
        "kind": "create",
        "task": {
            "name": "Morning check",
            "prompt": "Summarize overnight changes",
            "agentKind": "codex",
            "config": { "model": "gpt-5" },
            "recurrence": { "kind": "interval", "every": 30, "unit": "minutes" },
            "enabled": true
        }
    }))
    .expect("create body");
    let create_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/schedules/command",
            query: &[],
            headers: &headers,
            body: &create_body,
        },
        &ctx,
    )
    .expect("matched create");
    assert_eq!(create_resp.status, 200);
    let created_json: Value = serde_json::from_slice(&create_resp.body).expect("create json");
    let created_id = created_json["schedule"]["id"]
        .as_str()
        .expect("created id")
        .to_owned();
    assert!(!created_id.is_empty());
    assert!(uuid::Uuid::parse_str(&created_id).is_ok());
    let created_at = created_json["schedule"]["createdAt"]
        .as_str()
        .expect("createdAt")
        .to_owned();
    assert!(!created_at.is_empty());
    assert!(created_json["schedule"]["nextRunAt"].is_string());
    assert_eq!(created_json["schedule"]["lastStatus"], "never");
    assert!(
        !created_json["schedule"]
            .as_object()
            .expect("schedule obj")
            .contains_key("projectId"),
        "device schedule must omit projectId when unset"
    );
    assert_eq!(created_json["schedules"].as_array().map(Vec::len), Some(1));

    // 2. Update schedule with id at top level and enabled: false -> preserves createdAt
    let update_body = serde_json::to_vec(&json!({
        "kind": "update",
        "id": created_id,
        "task": {
            "name": "Morning check",
            "prompt": "Summarize overnight changes",
            "agentKind": "codex",
            "config": { "model": "gpt-5" },
            "recurrence": { "kind": "interval", "every": 30, "unit": "minutes" },
            "enabled": false
        }
    }))
    .expect("update body");
    let update_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/schedules/command",
            query: &[],
            headers: &headers,
            body: &update_body,
        },
        &ctx,
    )
    .expect("matched update");
    assert_eq!(update_resp.status, 200);
    let updated_json: Value = serde_json::from_slice(&update_resp.body).expect("update json");
    assert_eq!(updated_json["schedule"]["id"], created_id);
    assert_eq!(updated_json["schedule"]["enabled"], false);
    assert_eq!(updated_json["schedule"]["createdAt"], created_at);
    assert_eq!(updated_json["schedule"]["lastStatus"], "never");

    // 3. Run it now: the reply carries the schedule and its next run is kept.
    let command = |body: Value| {
        let body = serde_json::to_vec(&body).expect("command body");
        dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/schedules/command",
                query: &[],
                headers: &headers,
                body: &body,
            },
            &ctx,
        )
        .expect("matched command")
    };
    let run = command(json!({ "kind": "run", "id": created_id }));
    assert_eq!(run.status, 200);
    let run: Value = serde_json::from_slice(&run.body).expect("run json");
    assert_eq!(run["schedule"]["id"], created_id);
    assert_eq!(run["schedule"]["nextRunAt"], Value::Null);
    assert_eq!(run["schedule"]["iterationCount"], 1);
    assert_eq!(run["schedules"].as_array().map(Vec::len), Some(1));
    let missing = command(json!({ "kind": "run", "id": uuid::Uuid::new_v4().to_string() }));
    assert_eq!(missing.status, 404);
    let invalid = command(json!({ "kind": "create", "task": { "name": "no prompt" } }));
    assert_eq!(invalid.status, 400);

    // A device without terminal access can neither save nor start a command.
    let (pairing, _, _) = auth
        .mint_pairing_with_options(
            crate::auth::PairingOptions {
                scopes: vec!["session:read".to_owned(), "session:operate".to_owned()],
                label: None,
                ttl_ms: crate::auth::PAIRING_TTL_MS,
                ephemeral: false,
                session_ttl_ms: None,
            },
            false,
        )
        .expect("mint limited");
    let limited_token = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange limited")["accessToken"]
        .as_str()
        .expect("token")
        .to_owned();
    let mut limited = headers.clone();
    limited[0].1 = format!("Bearer {limited_token}");
    let mut shell = json!({
        "name": "Tests", "prompt": "echo hi",
        "agentKind": "shell", "config": { "model": "shell" },
        "recurrence": { "kind": "interval", "every": 30, "unit": "minutes" },
        "enabled": true,
        "automation": {
            "version": 1, "mode": { "kind": "new-thread" }, "maxRuntimeSeconds": 60,
            "maxIterations": null, "stopOnError": false, "misfirePolicy": "coalesce",
            "retryPolicy": { "kind": "none" }, "completionPolicy": { "kind": "none" },
            "action": "shell"
        },
    });
    let saved = durable
        .create_schedule(&shell, crate::durable::ScheduleCaller::Host)
        .expect("host create");
    shell["prompt"] = json!("echo other");
    for request in [
        json!({ "kind": "create", "task": shell }),
        json!({ "kind": "update", "id": saved["id"], "task": shell }),
        json!({ "kind": "run", "id": saved["id"] }),
    ] {
        let refused = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/schedules/command",
                query: &[],
                headers: &limited,
                body: &serde_json::to_vec(&request).expect("body"),
            },
            &ctx,
        )
        .expect("matched command");
        assert_eq!(refused.status, 403);
        let body: Value = serde_json::from_slice(&refused.body).expect("refusal json");
        assert!(body.to_string().contains("insufficient_scope"), "{body}");
    }
    durable
        .delete_schedule(saved["id"].as_str().expect("id"))
        .expect("delete shell schedule");

    // 4. Delete schedule
    let delete_body = serde_json::to_vec(&json!({
        "kind": "delete",
        "id": created_id
    }))
    .expect("delete body");
    let delete_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/schedules/command",
            query: &[],
            headers: &headers,
            body: &delete_body,
        },
        &ctx,
    )
    .expect("matched delete");
    assert_eq!(delete_resp.status, 200);
    let deleted_json: Value = serde_json::from_slice(&delete_resp.body).expect("delete json");
    assert_eq!(deleted_json["schedules"].as_array().map(Vec::len), Some(0));
}

#[test]
fn image_tickets_reject_revoked_sessions_and_reuse() {
    let tmp = tempfile::tempdir().unwrap();
    let auth = crate::auth::AuthStore::open(&tmp.path().join("auth.json"));
    let (pairing, _, _) = auth
        .mint_pairing_with_options(
            crate::auth::PairingOptions {
                scopes: crate::auth::OPERATOR_SCOPES
                    .iter()
                    .map(|s| (*s).to_owned())
                    .collect(),
                label: None,
                ttl_ms: crate::auth::PAIRING_TTL_MS,
                ephemeral: false,
                session_ttl_ms: None,
            },
            false,
        )
        .unwrap();
    let grant = auth.exchange_pairing(&pairing, None, None).unwrap();
    let session = grant["sessionId"].as_str().unwrap();
    let first = issue_image_ticket("image.png", session).unwrap();
    let second = issue_image_ticket("image.png", session).unwrap();
    let ticket = first["ticket"].as_str().unwrap();
    assert_eq!(
        consume_image_ticket(ticket, "image.png", Some(&auth)).unwrap(),
        session
    );
    assert!(consume_image_ticket(ticket, "image.png", Some(&auth)).is_err());
    assert!(auth.revoke_session(session).unwrap());
    assert!(
        consume_image_ticket(second["ticket"].as_str().unwrap(), "image.png", Some(&auth)).is_err()
    );
}
#[test]
fn file_media_ticket_range_renew_release_lifecycle() {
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

    let media_dir = tmp.path().join("media-proj");
    std::fs::create_dir_all(&media_dir).expect("mkdir media-proj");
    let wav_bytes: Vec<u8> = (0u8..64).collect();
    std::fs::write(media_dir.join("tone.wav"), &wav_bytes).expect("write wav");
    let modified_at = std::time::Duration::new(1_700_000_000, 123_456_700);
    std::fs::File::options()
        .write(true)
        .open(media_dir.join("tone.wav"))
        .and_then(|file| file.set_modified(std::time::UNIX_EPOCH + modified_at))
        .expect("set wav time");
    db.upsert_project(
        &json!({
            "id": "p-media",
            "name": "Media",
            "location": { "kind": "posix", "path": media_dir.to_string_lossy() },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("register media project");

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

    let auth_headers = vec![("authorization".to_owned(), format!("Bearer {token}"))];

    // Escape attempt with .. must be rejected.
    let escape_body = serde_json::to_vec(&json!({
        "access": "project",
        "projectLocation": { "kind": "posix", "path": media_dir.to_string_lossy() },
        "path": "../secret.wav"
    }))
    .expect("escape body");
    let escape_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/files/media-ticket",
            query: &[],
            headers: &auth_headers,
            body: &escape_body,
        },
        &ctx,
    )
    .expect("matched escape");
    assert_eq!(escape_resp.status, 403);

    let large_size = MAX_LOCAL_PROJECT_FILE_BYTES + 1;
    std::fs::File::create(media_dir.join("archive.zip"))
        .unwrap()
        .set_len(large_size)
        .unwrap();
    let issue = |attachment: bool| {
        let mut request = json!({
            "access": "project",
            "projectLocation": { "kind": "posix", "path": media_dir.to_string_lossy() },
            "path": "archive.zip",
        });
        if attachment {
            request["disposition"] = json!("attachment");
        }
        let body = serde_json::to_vec(&request).unwrap();
        dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/files/media-ticket",
                query: &[],
                headers: &auth_headers,
                body: &body,
            },
            &ctx,
        )
        .unwrap()
    };
    assert_eq!(issue(false).status, 413);
    let download = issue(true);
    assert_eq!(download.status, 200);
    let grant: Value = serde_json::from_slice(&download.body).unwrap();
    let query = [(
        "ticket".to_owned(),
        grant["ticket"].as_str().unwrap().to_owned(),
    )];
    let fetch = |headers: &[(String, String)]| {
        dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/files/media",
                query: &query,
                headers,
                body: &[],
            },
            &ctx,
        )
        .unwrap()
    };
    let full = fetch(&[]);
    assert_eq!(full.status, 200);
    assert_eq!(full.content_length, Some(large_size as usize));
    assert!(full.file.is_some() && full.body.is_empty());
    let tail = fetch(&[("range".to_owned(), "bytes=-1".to_owned())]);
    assert_eq!(tail.status, 206);
    assert_eq!(tail.content_length, Some(1));

    // 1. Issue media ticket
    let ticket_body = serde_json::to_vec(&json!({
        "access": "project",
        "projectLocation": { "kind": "posix", "path": media_dir.to_string_lossy() },
        "path": "tone.wav"
    }))
    .expect("ticket body");
    let ticket_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/files/media-ticket",
            query: &[],
            headers: &auth_headers,
            body: &ticket_body,
        },
        &ctx,
    )
    .expect("matched media-ticket");
    assert_eq!(ticket_resp.status, 200);
    let ticket_json: Value = serde_json::from_slice(&ticket_resp.body).expect("ticket json");
    let ticket = ticket_json["ticket"].as_str().expect("ticket").to_owned();
    assert!(ticket.starts_with("pc_media_"));
    assert_eq!(ticket.len(), 52);
    assert_eq!(ticket_json["sizeBytes"], 64);
    assert_eq!(ticket_json["contentType"], "audio/wav");
    assert!(ticket_json["expiresAt"].is_string());
    // The editor compares this with the time its own file read reported. Whole
    // milliseconds would look older, and the preview would load a second time.
    assert_eq!(
        ticket_json["modifiedAtMs"].as_f64(),
        Some(modified_at.as_secs_f64() * 1000.0)
    );

    // 2. GET /api/files/media?ticket=... WITHOUT Authorization header -> 200 full body
    let query = vec![("ticket".to_owned(), ticket.clone())];
    let full_resp = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/files/media",
            query: &query,
            headers: &[],
            body: &[],
        },
        &ctx,
    )
    .expect("matched media full");
    assert_eq!(full_resp.status, 200);
    assert_eq!(full_resp.content_type, "audio/wav");
    assert!(full_resp.body.is_empty());
    let mut full_bytes = Vec::new();
    std::io::Read::read_to_end(&mut &full_resp.file.as_ref().unwrap().file, &mut full_bytes)
        .unwrap();
    assert_eq!(full_bytes, wav_bytes);
    assert_eq!(full_resp.cache_control.as_deref(), Some("no-store"));
    for expected in [
        (
            "content-disposition",
            "inline; filename=\"tone.wav\"; filename*=UTF-8''tone.wav",
        ),
        ("content-security-policy", "sandbox; default-src 'none'"),
        ("referrer-policy", "no-referrer"),
    ] {
        assert!(
            full_resp
                .headers
                .iter()
                .any(|(k, v)| (k.as_str(), v.as_str()) == expected),
            "{expected:?}"
        );
    }
    assert!(
        full_resp
            .headers
            .iter()
            .any(|(k, v)| k == "accept-ranges" && v == "bytes")
    );
    assert!(
        full_resp
            .headers
            .iter()
            .any(|(k, v)| k == "x-content-type-options" && v == "nosniff")
    );

    // 3. GET /api/files/media?ticket=... with Range: bytes=8-15 -> 206 Partial Content
    let range_headers = vec![("range".to_owned(), "bytes=8-15".to_owned())];
    let range_resp = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/files/media",
            query: &query,
            headers: &range_headers,
            body: &[],
        },
        &ctx,
    )
    .expect("matched media range");
    assert_eq!(range_resp.status, 206);
    assert_eq!(range_resp.content_type, "audio/wav");
    assert!(range_resp.body.is_empty());
    let mut range_bytes = Vec::new();
    std::io::Read::read_to_end(
        &mut (&range_resp.file.as_ref().unwrap().file).take(8),
        &mut range_bytes,
    )
    .unwrap();
    assert_eq!(range_bytes, wav_bytes[8..=15]);
    assert!(
        range_resp
            .headers
            .iter()
            .any(|(k, v)| k == "content-range" && v == "bytes 8-15/64")
    );
    assert!(
        range_resp
            .headers
            .iter()
            .any(|(k, v)| k == "accept-ranges" && v == "bytes")
    );

    // 4. Bad range -> 416 Range Not Satisfiable
    let bad_range_headers = vec![("range".to_owned(), "bytes=100-200".to_owned())];
    let bad_range_resp = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/files/media",
            query: &query,
            headers: &bad_range_headers,
            body: &[],
        },
        &ctx,
    )
    .expect("matched media bad range");
    assert_eq!(bad_range_resp.status, 416);
    assert!(
        bad_range_resp
            .headers
            .iter()
            .any(|(k, v)| k == "content-range" && v == "bytes */64")
    );

    // 5. Renew media ticket
    let renew_body = serde_json::to_vec(&json!({ "ticket": ticket })).expect("renew body");
    let renew_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/files/media-renew",
            query: &[],
            headers: &auth_headers,
            body: &renew_body,
        },
        &ctx,
    )
    .expect("matched media-renew");
    assert_eq!(renew_resp.status, 200);
    let renew_json: Value = serde_json::from_slice(&renew_resp.body).expect("renew json");
    assert_eq!(renew_json["ticket"], ticket);
    assert_eq!(renew_json["sizeBytes"], 64);
    assert_eq!(renew_json["contentType"], "audio/wav");

    // A replaced file never continues under the old grant.
    std::fs::write(media_dir.join("tone.wav"), [7_u8; 65]).expect("replace wav");
    for (method, path, query, body) in [
        ("GET", "/api/files/media", &query[..], &[][..]),
        ("POST", "/api/files/media-renew", &[][..], &renew_body[..]),
    ] {
        let response = dispatch_v3_api(
            &V3Request {
                method,
                path,
                query,
                headers: &auth_headers,
                body,
            },
            &ctx,
        )
        .expect("matched replaced media");
        assert_eq!(response.status, 409, "{method} {path}");
        let error: Value = serde_json::from_slice(&response.body).expect("error json");
        assert_eq!(error["error"]["code"], "media_file_changed");
    }

    // 6. Release media ticket
    let release_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/files/media-release",
            query: &[],
            headers: &auth_headers,
            body: &renew_body,
        },
        &ctx,
    )
    .expect("matched media-release");
    assert_eq!(release_resp.status, 200);
    let release_json: Value = serde_json::from_slice(&release_resp.body).expect("release json");
    assert_eq!(release_json["ok"], true);

    // 7. Rejected after release
    let after_release_resp = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/files/media",
            query: &query,
            headers: &[],
            body: &[],
        },
        &ctx,
    )
    .expect("matched media after release");
    assert_eq!(after_release_resp.status, 401);

    let renew_after_release = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/files/media-renew",
            query: &[],
            headers: &auth_headers,
            body: &renew_body,
        },
        &ctx,
    )
    .expect("matched renew after release");
    assert_eq!(renew_after_release.status, 404);

    // Release and session revocation both end a stream already under way.
    let body = full_resp.file.expect("streamed body");
    let released = body.guard.as_ref().expect("guarded stream");
    assert!(released.lifetime.is_revoked());
    let response = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/files/media-ticket",
            query: &[],
            headers: &auth_headers,
            body: &ticket_body,
        },
        &ctx,
    )
    .expect("matched second ticket");
    let second: Value = serde_json::from_slice(&response.body).expect("ticket json");
    let second_query = [(
        "ticket".to_owned(),
        second["ticket"].as_str().expect("ticket").to_owned(),
    )];
    let streaming = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/files/media",
            query: &second_query,
            headers: &[],
            body: &[],
        },
        &ctx,
    )
    .expect("matched second media")
    .file
    .expect("streamed body");
    let streaming = streaming.guard.as_ref().expect("guarded stream");
    assert!(!streaming.lifetime.is_revoked());
    // Removing the project ends its grants; the file itself is untouched.
    let second_body = serde_json::to_vec(&json!({ "ticket": second["ticket"] })).expect("body");
    let read = |method, path, query, headers, body| {
        dispatch_v3_api(
            &V3Request {
                method,
                path,
                query,
                headers,
                body,
            },
            &ctx,
        )
        .expect("matched media")
        .status
    };
    let get = || {
        read(
            "GET",
            "/api/files/media",
            &second_query[..],
            &[][..],
            &[][..],
        )
    };
    let renew = || {
        read(
            "POST",
            "/api/files/media-renew",
            &[][..],
            &auth_headers[..],
            &second_body[..],
        )
    };
    assert_eq!((get(), renew()), (200, 200));
    assert!(
        db.delete_project("p-media", &events)
            .expect("remove project")
    );
    assert_eq!((get(), renew()), (403, 403));

    let session = auth.list_sessions(|_| false)[0].id.clone();
    assert!(auth.revoke_session(&session).expect("revoke"));
    assert!(streaming.lifetime.is_revoked());
}

#[test]
fn void_remote_procedures_omit_result_field_on_wire() {
    let tmp = tempfile::tempdir().expect("tempdir");
    // A managed folder under the supervisor's test home, `<base>/home`.
    let skills_root = tmp.path().join("home/home/.agents/skills");
    let skill_dir = skills_root.join("sample-skill");
    std::fs::create_dir_all(&skill_dir).expect("mkdir skill");
    std::fs::write(
        skill_dir.join("SKILL.md"),
        "---\nname: sample-skill\ndescription: demo\n---\nBody\n",
    )
    .expect("write skill");

    let db =
        std::sync::Arc::new(EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("open db"));
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = std::sync::Arc::new(EventBus::new());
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

    let headers = vec![
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];

    assert!(is_void_remote_procedure("setSkillEnabled"));
    assert!(is_void_remote_procedure("deleteSkill"));
    assert!(!is_void_remote_procedure("scanSkills"));

    // Non-void procedure returns { result: ... }
    let scan_body = serde_json::to_vec(&json!({
        "procedure": "scanSkills",
        "payload": {}
    }))
    .expect("scan body");
    let scan_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/git/call",
            query: &[],
            headers: &headers,
            body: &scan_body,
        },
        &ctx,
    )
    .expect("matched scan");
    assert_eq!(scan_resp.status, 200);
    let scan_json: Value = serde_json::from_slice(&scan_resp.body).expect("scan json");
    assert!(scan_json.as_object().expect("obj").contains_key("result"));

    // Void procedure `setSkillEnabled` returns {} without "result" key
    let toggle_body = serde_json::to_vec(&json!({
        "procedure": "setSkillEnabled",
        "payload": {
            "absolutePath": skill_dir.to_string_lossy(),
            "enabled": false
        }
    }))
    .expect("toggle body");
    let toggle_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/git/call",
            query: &[],
            headers: &headers,
            body: &toggle_body,
        },
        &ctx,
    )
    .expect("matched setSkillEnabled");
    assert_eq!(toggle_resp.status, 200);
    let toggle_json: Value = serde_json::from_slice(&toggle_resp.body).expect("toggle json");
    assert_eq!(toggle_json, json!({}));
    assert!(!toggle_json.as_object().expect("obj").contains_key("result"));
}

#[test]
fn session_read_only_caller_is_blocked_from_external_media_unregistered_projects_and_symlinks() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();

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
    let read_token = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange")["accessToken"]
        .as_str()
        .expect("token")
        .to_owned();

    let secret_dir = tmp.path().join("unregistered-dir");
    std::fs::create_dir_all(&secret_dir).expect("mkdir secret");
    std::fs::write(secret_dir.join("note.txt"), b"secret").expect("write txt");
    std::fs::write(secret_dir.join("tone.wav"), b"RIFF").expect("write wav");

    let home_dir = tmp.path().join("home-dir");
    std::fs::create_dir_all(&home_dir).expect("mkdir home");
    std::fs::write(home_dir.join("home.txt"), b"home").expect("write home txt");
    db.upsert_project(
        &json!({
            "id": crate::db::HOME_PROJECT_ID,
            "name": "Home",
            "location": { "kind": "posix", "path": home_dir.to_string_lossy() },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("register home project");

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
    let headers = vec![("authorization".to_owned(), format!("Bearer {read_token}"))];

    let ext_body = serde_json::to_vec(&json!({
        "access": "external",
        "projectLocation": { "kind": "posix", "path": secret_dir.to_string_lossy() },
        "path": secret_dir.join("tone.wav").to_string_lossy(),
    }))
    .expect("ext body");
    let ext_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/files/media-ticket",
            query: &[],
            headers: &headers,
            body: &ext_body,
        },
        &ctx,
    )
    .expect("matched ext");
    assert_eq!(ext_resp.status, 403);

    let unreg_media_body = serde_json::to_vec(&json!({
        "access": "project",
        "projectLocation": { "kind": "posix", "path": secret_dir.to_string_lossy() },
        "path": "tone.wav",
    }))
    .expect("unreg media");
    let unreg_media_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/files/media-ticket",
            query: &[],
            headers: &headers,
            body: &unreg_media_body,
        },
        &ctx,
    )
    .expect("matched unreg media");
    assert_eq!(unreg_media_resp.status, 403);

    let unreg_proc_body = serde_json::to_vec(&json!({
        "procedure": "readProjectFile",
        "payload": {
            "projectLocation": { "kind": "posix", "path": secret_dir.to_string_lossy() },
            "path": "note.txt",
        }
    }))
    .expect("unreg proc");
    let unreg_proc_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/git/call",
            query: &[],
            headers: &headers,
            body: &unreg_proc_body,
        },
        &ctx,
    )
    .expect("matched unreg proc");
    assert_eq!(unreg_proc_resp.status, 403);

    let home_proc_body = serde_json::to_vec(&json!({
        "procedure": "readProjectFile",
        "payload": {
            "projectLocation": { "kind": "posix", "path": home_dir.to_string_lossy() },
            "path": "home.txt",
        }
    }))
    .expect("home proc");
    let home_proc_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/git/call",
            query: &[],
            headers: &headers,
            body: &home_proc_body,
        },
        &ctx,
    )
    .expect("matched home proc");
    assert_eq!(home_proc_resp.status, 403);

    let rel_img = read_local_image_fallback(Path::new("relative.png"));
    assert_eq!(rel_img.status, 403);

    #[cfg(unix)]
    {
        let target_png = secret_dir.join("real.png");
        std::fs::write(&target_png, b"pngdata").expect("write png");
        let link_png = secret_dir.join("link.png");
        std::os::unix::fs::symlink(&target_png, &link_png).expect("symlink png");
        let link_resp = read_local_image_fallback(&link_png);
        assert_eq!(link_resp.status, 403);
    }
}

#[test]
fn push_config_register_and_unregister_use_vapid_and_managed_push() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = crate::db::EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let (pairing, _, _) = auth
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
        .expect("mint");
    let token = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange")["accessToken"]
        .as_str()
        .expect("token")
        .to_owned();
    let events = EventBus::new();
    let headers = vec![
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            crate::http_v3::REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    let ctx = V3DispatchContext {
        owner_generation: "gen-1",
        desktop_id: "desk-1",
        host_label: "Test",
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
        computer_use: None,
    };

    let cfg = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/push/config",
            query: &[],
            headers: &headers,
            body: &[],
        },
        &ctx,
    )
    .expect("push-config");
    assert_eq!(cfg.status, 200);
    let cfg_json: Value = serde_json::from_slice(&cfg.body).expect("json");
    assert!(!cfg_json["publicKey"].as_str().unwrap_or("").is_empty());

    let reg_body = serde_json::to_vec(&json!({
        "deviceId": "web-device-1234",
        "platform": "web",
        "webPushSubscription": {
            "endpoint": "https://push.example/send/1",
            "expirationTime": Value::Null,
            "keys": {
                "p256dh": "BTestKey",
                "auth": "TestAuth",
            }
        },
        "webAppBasePath": "/",
    }))
    .expect("body");
    let reg_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/push/register",
            query: &[],
            headers: &headers,
            body: &reg_body,
        },
        &ctx,
    )
    .expect("register");
    assert_eq!(reg_resp.status, 200);
    let list =
        crate::managed_push::dispatch(dir.path(), "host.push.list", &json!({})).expect("list");
    assert_eq!(list.as_array().expect("arr").len(), 1);

    let wrong_body = serde_json::to_vec(&json!({
        "deviceId": "ios-device-1234",
        "platform": "ios",
        "deviceToken": "tok-1",
        "activityTokens": {},
        "routing": {
            "version": 1,
            "clientConnectionId": "abcdefab-1234-4123-8123-123456789abc",
            "desktopId": "wrong-desktop",
        }
    }))
    .expect("wrong body");
    let wrong_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/push/register",
            query: &[],
            headers: &headers,
            body: &wrong_body,
        },
        &ctx,
    )
    .expect("mismatch");
    assert_eq!(wrong_resp.status, 409);

    let unreg_body = serde_json::to_vec(&json!({ "deviceId": "web-device-1234" })).expect("unreg");
    let unreg_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/push/unregister",
            query: &[],
            headers: &headers,
            body: &unreg_body,
        },
        &ctx,
    )
    .expect("unregister");
    assert_eq!(unreg_resp.status, 200);
    let list_after = crate::managed_push::dispatch(dir.path(), "host.push.list", &json!({}))
        .expect("list after");
    assert_eq!(list_after.as_array().expect("arr").len(), 0);
}

#[test]
fn new_worktrees_follow_the_project_then_the_host_setting() {
    let windows = json!({ "kind": "windows", "path": "C:\\repo\\" });
    let wsl = json!({ "kind": "wsl", "distro": "U", "linuxPath": "/repo" });
    let saved = json!({ "worktreeStorageMode": "global", "worktreeBasePath": " D:\\trees ",
        "wslWorktreeBasePath": "/trees" });
    let place = |settings: &Value, project: Value, location: &Value| {
        worktree_placement(settings, &project, location)
    };
    let at = |root: &str, omit: bool| Some((root.to_owned(), omit));
    assert_eq!(place(&json!({}), json!(null), &windows), None);
    assert_eq!(place(&saved, json!(null), &windows), at("D:\\trees", false));
    assert_eq!(place(&saved, json!(null), &wsl), at("/trees", false));
    assert_eq!(
        place(&saved, json!({ "basePath": "E:\\mine" }), &windows),
        at("E:\\mine", false)
    );
    let relative = json!({ "mode": "project-relative" });
    assert_eq!(
        place(&saved, relative.clone(), &windows),
        at("C:\\repo\\.poracode\\worktrees", true)
    );
    assert_eq!(
        place(&saved, relative, &wsl),
        at("/repo/.poracode/worktrees", true)
    );
}

#[test]
fn download_names_are_safe_in_both_header_forms() {
    assert_eq!(
        super::content_disposition("r\u{e9}sum\u{e9} \"a\"(1)*'\r\n/.zip", true),
        "attachment; filename=\"r_sum_ _a_(1)*'___.zip\"; \
         filename*=UTF-8''r%C3%A9sum%C3%A9%20%22a%22%281%29%2A%27___.zip"
    );
    assert_eq!(
        super::content_disposition("", false),
        "inline; filename=\"preview\"; filename*=UTF-8''preview"
    );
}

/// A manager's request against a host with `root` registered as a project.
fn manager_request(
    root: &Path,
    method: &str,
    path: &str,
    query: &[(String, String)],
    body: &[u8],
) -> V3Response {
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
            "id": "p-links",
            "name": "Links",
            "location": { "kind": "posix", "path": root.to_string_lossy() },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("register project");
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
    dispatch_v3_api(
        &V3Request {
            method,
            path,
            query,
            headers: &[("authorization".to_owned(), format!("Bearer {token}"))],
            body,
        },
        &ctx,
    )
    .expect("matched route")
}

/// The media-ticket status for `path` under `location`.
fn media_ticket_status(root: &Path, location: Value, access: &str, path: &str) -> u16 {
    let body =
        serde_json::to_vec(&json!({"access": access, "projectLocation": location, "path": path}))
            .expect("body");
    manager_request(root, "POST", "/api/files/media-ticket", &[], &body).status
}

fn link_directory(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).expect("symlink");
    #[cfg(windows)]
    assert!(
        std::process::Command::new("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .args([link, target])
            .output()
            .expect("mklink")
            .status
            .success()
    );
}

#[test]
fn media_links_are_followed_only_while_they_stay_in_the_project() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let root = tmp.path().join("project");
    let outside = tmp.path().join("outside");
    std::fs::create_dir_all(root.join("real")).expect("project");
    std::fs::create_dir_all(&outside).expect("outside");
    std::fs::write(root.join("real").join("in.png"), b"png").expect("in");
    std::fs::write(outside.join("out.png"), b"png").expect("out");
    link_directory(&root.join("real"), &root.join("inner"));
    link_directory(&outside, &root.join("escape"));
    let location = json!({"kind": "posix", "path": root.to_string_lossy()});
    let status =
        |access: &str, path: &str| media_ticket_status(&root, location.clone(), access, path);

    assert_eq!(status("project", "inner/in.png"), 200);
    assert_eq!(status("project", "escape/out.png"), 403);
    let linked = root.join("escape").join("out.png");
    assert_eq!(status("external", &linked.to_string_lossy()), 200);
}

#[cfg(windows)]
#[test]
fn external_media_resolves_linux_paths_of_a_wsl_project() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let file = tmp.path().join("shot.png");
    std::fs::write(&file, b"png").expect("png");
    let linux = crate::native_supervisor::wsl::windows_path_to_wsl_mnt(&file.to_string_lossy())
        .expect("mnt path");
    let location = json!({
        "kind": "wsl", "distro": "Ubuntu",
        "linuxPath": "/home/me/repo",
        "uncPath": r"\\wsl.localhost\Ubuntu\home\me\repo"
    });
    assert_eq!(
        media_ticket_status(tmp.path(), location.clone(), "external", &linux),
        200
    );
    let posix = json!({"kind": "posix", "path": tmp.path().to_string_lossy()});
    assert_eq!(
        media_ticket_status(tmp.path(), posix, "external", &linux),
        400,
        "Linux paths are only mapped for WSL projects"
    );
}

#[test]
fn image_routes_serve_a_card_variant_only_when_asked() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let file = tmp.path().join("shot.png");
    let noisy = image::RgbImage::from_fn(1200, 600, |x, y| {
        let n = x.wrapping_mul(2_654_435_761) ^ y.wrapping_mul(40_503);
        let [_, r, g, b] = n.to_be_bytes();
        image::Rgb([r, g, b])
    });
    noisy.save(&file).expect("png");
    let original = std::fs::read(&file).expect("read");
    let get = |variant: Option<&str>| {
        let mut query = vec![("path".to_owned(), file.to_string_lossy().into_owned())];
        query.extend(variant.map(|v| ("variant".to_owned(), v.to_owned())));
        manager_request(tmp.path(), "GET", "/api/files/image", &query, &[])
    };

    let full = get(None);
    assert_eq!((full.status, &full.body), (200, &original));
    let card = get(Some("card"));
    assert_eq!(
        (card.status, card.content_type.as_str()),
        (200, "image/jpeg")
    );
    assert_eq!(card.content_length, Some(card.body.len()));
    assert!(card.body.len() < original.len());
}

#[test]
fn wsl_project_reads_need_the_distribution_to_confirm_containment() {
    use std::sync::atomic::AtomicBool;

    let project = tempfile::tempdir().expect("project");
    std::fs::write(project.path().join("shot.png"), b"png").expect("png");
    std::fs::write(project.path().join("note.txt"), b"text").expect("text");
    let host_path = project.path().to_string_lossy().into_owned();
    // A Windows host reads the share path, and a Linux host the Linux path.
    let location = json!({
        "kind": "wsl", "distro": "Ubuntu",
        "linuxPath": if cfg!(windows) { "/home/me/repo" } else { host_path.as_str() },
        "uncPath": host_path,
    });

    let inside = Arc::new(AtomicBool::new(true));
    let answer = Arc::clone(&inside);
    let (bridge, requests) =
        crate::supervisor_bridge::fake::supervisor(move |method, params| match method {
            "containDistroProjectFiles" => Ok(params["paths"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|path| answer.load(Ordering::SeqCst) && path != "link.txt")
                .collect()),
            _ => Ok(json!({ "content": "text" })),
        });
    // The stored location spells the fields it does not use as null.
    let asked = || {
        requests
            .try_iter()
            .map(|(method, mut params)| {
                if let Some(fields) = params["projectLocation"].as_object_mut() {
                    fields.retain(|_, value| !value.is_null());
                }
                (method, params)
            })
            .collect::<Vec<_>>()
    };
    let contains = |path: &str| {
        (
            "containDistroProjectFiles".to_owned(),
            json!({ "projectLocation": location, "paths": [path] }),
        )
    };

    let project = register_wsl_project(&location);
    let send = |method: &str, path: &str, query: &[(String, String)], body: Value| {
        project.send(&bridge, method, path, query, body)
    };
    let mint = || {
        send(
            "POST",
            "/api/files/media-ticket",
            &[],
            json!({ "access": "project", "projectLocation": location, "path": "shot.png" }),
        )
    };
    let read_text = |extra: Value| {
        let mut body = json!({ "procedure": "readProjectFile",
            "payload": { "projectLocation": location, "path": "note.txt" } });
        if !extra.is_null() {
            body["fileRevisions"] = extra;
        }
        send("POST", "/api/git/call", &[], body)
    };

    let minted = mint();
    assert_eq!(minted.status, 200);
    assert_eq!(asked(), [contains("shot.png")]);
    let ticket = serde_json::from_slice::<Value>(&minted.body).expect("json")["ticket"]
        .as_str()
        .expect("ticket")
        .to_owned();
    let query = [("ticket".to_owned(), ticket.clone())];
    let fetch = || send("GET", "/api/files/media", &query, Value::Null);
    let renew = || {
        send(
            "POST",
            "/api/files/media-renew",
            &[],
            json!({ "ticket": ticket }),
        )
    };
    assert_eq!((fetch().status, renew().status), (200, 200));
    assert_eq!(asked(), [contains("shot.png"), contains("shot.png")]);
    assert_eq!(read_text(Value::Null).status, 200);
    let calls = asked();
    assert_eq!(calls[0], contains("note.txt"));
    assert_eq!(calls[1].0, "readProjectFile");

    // One question covers a whole batch, and only what is outside is withheld.
    let revisions = read_text(json!({ "version": 1, "paths": ["note.txt", "link.txt"] }));
    let revisions =
        &serde_json::from_slice::<Value>(&revisions.body).expect("json")["result"]["revisions"];
    assert_eq!(revisions[0]["path"], "note.txt");
    assert!(revisions[1].is_null());
    let questions = asked()
        .into_iter()
        .filter(|(method, _)| method == "containDistroProjectFiles");
    assert_eq!(questions.count(), 1);

    inside.store(false, Ordering::SeqCst);
    for refused in [mint(), fetch(), renew(), read_text(Value::Null)] {
        assert_eq!(refused.status, 403);
        assert!(refused.file.is_none());
    }
    let revisions = read_text(json!({ "version": 1, "paths": ["note.txt"] }));
    assert_eq!(
        serde_json::from_slice::<Value>(&revisions.body).expect("json")["result"]["revisions"],
        json!([null])
    );
    assert!(
        asked()
            .iter()
            .all(|(method, _)| method == "containDistroProjectFiles")
    );
}

#[test]
fn media_of_a_linked_wsl_project_is_resolved_by_the_distribution() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let root = std::fs::canonicalize(tmp.path()).expect("root");
    std::fs::write(root.join("shot.png"), b"png").expect("png");
    std::fs::write(root.join("other.png"), b"png").expect("png");
    // Windows cannot follow a linked folder, so neither path is there for it.
    let unreachable = root.join("linked").to_string_lossy().into_owned();
    let location = json!({
        "kind": "wsl", "distro": "Ubuntu",
        "linuxPath": if cfg!(windows) { "/home/me/linked" } else { unreachable.as_str() },
        "uncPath": unreachable,
    });

    let answer = Arc::new(std::sync::Mutex::new(Ok(json!({
        "root": root, "path": root.join("shot.png"),
    }))));
    let resolved = Arc::clone(&answer);
    let (bridge, requests) =
        crate::supervisor_bridge::fake::supervisor(move |method, _| match method {
            "resolveDistroProjectPath" => resolved.lock().expect("answer").clone(),
            _ => Err("unexpected supervisor method"),
        });
    let asked = || {
        requests
            .try_iter()
            .map(|(method, params)| {
                assert_eq!(method, "resolveDistroProjectPath");
                let location = &params["projectLocation"];
                (
                    location["linuxPath"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned(),
                    params["path"].as_str().unwrap_or_default().to_owned(),
                )
            })
            .collect::<Vec<_>>()
    };
    let project = register_wsl_project(&location);
    let send = |method: &str, path: &str, query: &[(String, String)], body: Value| {
        project.send(&bridge, method, path, query, body)
    };
    let mint = |body: Value| send("POST", "/api/files/media-ticket", &[], body);
    let in_project =
        || mint(json!({ "access": "project", "projectLocation": location, "path": "shot.png" }));
    let linux = location["linuxPath"].as_str().expect("linux").to_owned();
    let shot = (linux.clone(), "shot.png".to_owned());

    let minted = in_project();
    assert_eq!(minted.status, 200);
    assert_eq!(asked(), std::slice::from_ref(&shot));
    let ticket = serde_json::from_slice::<Value>(&minted.body).expect("json")["ticket"]
        .as_str()
        .expect("ticket")
        .to_owned();
    let query = [("ticket".to_owned(), ticket.clone())];
    let fetch = || send("GET", "/api/files/media", &query, Value::Null);
    assert_eq!(fetch().status, 200);
    let renewed = send(
        "POST",
        "/api/files/media-renew",
        &[],
        json!({ "ticket": ticket }),
    );
    assert_eq!(renewed.status, 200);
    assert_eq!(asked(), [shot.clone(), shot.clone()], "one question each");

    // The link moved: the same path is now another file.
    *answer.lock().expect("answer") = Ok(json!({ "root": root, "path": root.join("other.png") }));
    assert_eq!(fetch().status, 403);
    for (refusal, status) in [("outside", 403), ("missing", 404)] {
        *answer.lock().expect("answer") = Ok(json!({ "refused": refusal }));
        assert_eq!(in_project().status, status, "{refusal}");
        assert_eq!(fetch().status, status, "{refusal}");
    }
    // A target outside the reported folder is never opened.
    *answer.lock().expect("answer") =
        Ok(json!({ "root": root.join("sub"), "path": root.join("shot.png") }));
    assert_eq!(in_project().status, 403);
    *answer.lock().expect("answer") = Err("the distribution is stopped");
    assert_ne!(in_project().status, 200);
    asked();

    // An absolute Linux path is anchored at its own folder. The drive does not
    // exist, so the host never reaches into a real distribution.
    *answer.lock().expect("answer") = Ok(json!({ "root": root, "path": root.join("shot.png") }));
    let external = mint(json!({ "access": "external", "projectLocation": location,
        "path": "/mnt/q/poracode-missing/shot.png" }));
    assert_eq!(external.status, 200);
    assert_eq!(
        asked(),
        [("/mnt/q/poracode-missing".to_owned(), "shot.png".to_owned())]
    );
}

/// A host with one registered WSL project and an operator's session.
struct WslProject {
    db: EmbeddedDb,
    auth: AuthStore,
    events: EventBus,
    token: String,
    // Dropped last: Windows cannot delete a folder with open files in it.
    _state: tempfile::TempDir,
}

fn register_wsl_project(location: &Value) -> WslProject {
    let state = tempfile::tempdir().expect("state");
    let db = EmbeddedDb::open(&state.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&state.path().join("auth.json"));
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
        &json!({ "id": "p-wsl", "name": "Wsl", "location": location,
            "createdAt": "2026-01-01T00:00:00.000Z" }),
        0,
        &events,
    )
    .expect("register project");
    WslProject {
        _state: state,
        db,
        auth,
        events,
        token,
    }
}

impl WslProject {
    fn send(
        &self,
        bridge: &crate::supervisor_bridge::SupervisorBridgeClient,
        method: &str,
        path: &str,
        query: &[(String, String)],
        body: Value,
    ) -> V3Response {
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
            db: Some(&self.db),
            auth: Some(&self.auth),
            events: &self.events,
            native_supervisor: None,
            supervisor_bridge: Some(bridge),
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
        let headers = [
            ("authorization".to_owned(), format!("Bearer {}", self.token)),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ];
        let body = serde_json::to_vec(&body).expect("body");
        dispatch_v3_api(
            &V3Request {
                method,
                path,
                query,
                headers: &headers,
                body: &body,
            },
            &ctx,
        )
        .expect("matched route")
    }
}

#[test]
fn an_older_worktree_listing_cannot_overwrite_newer_thread_links() {
    let repo = tempfile::tempdir().expect("repo");
    let location = json!({"kind": "posix", "path": repo.path().to_string_lossy()});
    let state = tempfile::tempdir().expect("state");
    let db = Arc::new(EmbeddedDb::open(&state.path().join("state.sqlite")).expect("db"));
    let auth = AuthStore::open(&state.path().join("auth.json"));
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
        &json!({ "id": "p1", "name": "A", "location": location,
            "createdAt": "2026-01-01T00:00:00.000Z" }),
        0,
        &events,
    )
    .expect("project");
    db.upsert_thread(
        &json!({ "id": "t1", "projectId": "p1", "title": "T", "agentKind": "claude",
            "worktreePath": "/trees/topic", "worktreeBranch": "topic",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z" }),
        0,
        &events,
    )
    .expect("thread");

    let listing = |path: &str| json!([{ "path": path, "branch": "topic", "isMain": false }]);
    let newer_runs_first = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let overlap = Arc::clone(&newer_runs_first);
    let (during_db, during_location) = (Arc::clone(&db), location.clone());
    let (bridge, _requests) = crate::supervisor_bridge::fake::supervisor(move |_, _| {
        // A second listing begins and finishes while the first one is running.
        if overlap.swap(false, Ordering::SeqCst) {
            let newer = during_db.begin_worktree_observation("p1");
            during_db
                .reconcile_worktree_links(&newer, &during_location, &listing("/trees/moved"))
                .expect("newer listing");
        }
        Ok(json!({ "worktrees": listing("/trees/stale") }))
    });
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
        supervisor_bridge: Some(&bridge),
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
    let list = || {
        let body = serde_json::to_vec(&json!({ "procedure": "gitListWorktrees",
            "payload": { "projectLocation": location } }))
        .expect("body");
        let response = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/git/call",
                query: &[],
                headers: &[
                    ("authorization".to_owned(), format!("Bearer {token}")),
                    (
                        REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                        crate::REMOTE_PROTOCOL_VERSION.to_string(),
                    ),
                ],
                body: &body,
            },
            &ctx,
        )
        .expect("matched route");
        assert_eq!(response.status, 200);
    };
    let linked = || {
        db.execute_op("read_thread", &json!({ "id": "t1" }))
            .expect("read thread")["worktreePath"]
            .clone()
    };

    list();
    assert_eq!(linked(), "/trees/moved");
    // With nothing overlapping, the listing is applied.
    list();
    assert_eq!(linked(), "/trees/stale");
}
