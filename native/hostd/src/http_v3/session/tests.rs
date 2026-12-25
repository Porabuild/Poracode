#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;
use crate::auth::{AuthStore, OPERATOR_SCOPES};
use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::http_v3::{REMOTE_PROTOCOL_VERSION_HEADER, dispatch_v3_api};

fn test_ctx<'a>(
    db: &'a EmbeddedDb,
    auth: &'a AuthStore,
    events: &'a EventBus,
    host_mode: &'a str,
) -> (V3DispatchContext<'a>, String) {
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
        host_mode,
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
    };
    (ctx, token)
}

#[test]
fn catalog_read_refusals_preserve_status_and_client_error_shape() {
    let map =
        |failure| map_catalog_read_result(json!({"$poracodeReadFailure": failure}), false, None);
    let body =
        json!({"error":{"code":"legacy_read_too_large"},"legacyRead":{"resource":"catalog"}});
    let legacy = map(json!({"kind":"legacy-too-large","body": body}));
    assert_eq!(legacy.status, 503);
    assert_eq!(
        legacy.headers,
        vec![("Retry-After".to_owned(), "1".to_owned())]
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&legacy.body).expect("legacy"),
        body
    );
    let missing = map(
        json!({"kind":"http","code":"thread_not_found","status":404,"message":"Thread not found."}),
    );
    assert_eq!(missing.status, 404);
    assert_eq!(
        serde_json::from_slice::<Value>(&missing.body).expect("error")["error"]["code"],
        "thread_not_found"
    );
    for resource in ["project", "thread"] {
        let cursor = map(json!({"kind":"catalog-cursor","resource":resource}));
        assert_eq!(cursor.status, 400);
        assert_eq!(
            serde_json::from_slice::<Value>(&cursor.body).expect("cursor")["error"]["code"],
            format!("invalid_{resource}_cursor")
        );
    }
}

#[test]
fn conversation_search_rejects_invalid_cursors_and_never_falls_back_to_unfiltered_results() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let path = tmp.path().join("state.sqlite");
    let db = EmbeddedDb::open(&path).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();
    let (ctx, token) = test_ctx(&db, &auth, &events, "helper");
    let headers = [
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    let search = |params: &[(&str, &str)]| {
        let query: Vec<_> = params
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        let response = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/search/conversations",
                query: &query,
                headers: &headers,
                body: &[],
            },
            &ctx,
        )
        .expect("matched search");
        (
            response.status,
            serde_json::from_slice::<Value>(&response.body).expect("json"),
        )
    };
    let query = [
        ("version", "1"),
        ("query", "needle"),
        ("projectId", "scope"),
    ];
    rusqlite::Connection::open(&path)
        .expect("connection")
        .execute_batch(
            r#"INSERT INTO projects(id,name,location_kind,location_path,created_at)
                   VALUES ('scope','Search','posix','/search','2026-01-01');
                   INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                   VALUES ('t','scope','Search','test','{}','inactive','none','2026-01-01','2026-01-01');
                   WITH RECURSIVE items(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM items WHERE i<33)
                   INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams)
                   SELECT 't','item'||i,i,'user_message','completed',
                     '{"content":[{"kind":"text","text":"needle"}]}','{}' FROM items;"#,
        )
        .expect("seed pending messages");
    let mut page = query.to_vec();
    page.push(("limit", "50"));
    for (count, indexing) in [(32, true), (33, false)] {
        let (status, body) = search(&page);
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["indexing"], indexing);
        assert_eq!(body["entries"].as_array().unwrap().len(), count);
    }
    assert_eq!(search(&query[1..]).0, 400);
    assert_eq!(search(&[("version", "2"), ("query", "needle")]).0, 400);
    for (key, value) in [
        ("limit", "0"),
        ("limit", "51"),
        ("limit", "bad"),
        ("includeArchived", "yes"),
    ] {
        let mut invalid = query.to_vec();
        invalid.push((key, value));
        assert_eq!(search(&invalid).0, 400);
    }
    let mut invalid = query.to_vec();
    invalid.push(("cursor", "wrong"));
    let (status, body) = search(&invalid);
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_search_cursor");
    rusqlite::Connection::open(&path)
        .expect("connection")
        .execute_batch("DROP TABLE conversation_search_pending")
        .expect("break search index");
    let (status, body) = search(&query);
    assert_eq!(status, 500);
    assert_eq!(body["error"]["code"], "database_error");
    assert!(body.get("results").is_none());
    db.clean_shutdown();
}

#[test]
fn settings_write_rejects_malformed_version_without_mutation() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();
    let (ctx, _) = test_ctx(&db, &auth, &events, "helper");
    db.update_shared_settings(&json!({"themeMode": "light"}), Some(0), &events)
        .expect("initial settings");
    for version in [
        json!(true),
        json!(1.5),
        json!("invalid"),
        json!(-1),
        json!({}),
    ] {
        let body = serde_json::to_vec(&json!({
            "expectedVersion": version, "settings": {"themeMode": "dark"}
        }))
        .expect("body");
        let response = handle_settings_write(
            &V3Request {
                method: "PUT",
                path: "/api/settings",
                query: &[],
                headers: &[],
                body: &body,
            },
            &ctx,
        );
        assert_eq!(response.status, 400);
    }
    let body = serde_json::to_vec(&json!({
        "version": "0", "settings": {"themeMode": "dark"}
    }))
    .expect("body");
    let response = handle_settings_write(
        &V3Request {
            method: "PUT",
            path: "/api/settings",
            query: &[],
            headers: &[],
            body: &body,
        },
        &ctx,
    );
    assert_eq!(response.status, 409);
    let settings = db.settings().expect("settings");
    assert_eq!(settings["version"], 1);
    assert_eq!(settings["settings"]["themeMode"], "light");
}

#[test]
fn environment_descriptor_and_bounded_or_legacy_snapshots_omit_nulls() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();

    db.upsert_project(
        &json!({
            "id": "p1",
            "name": "Repo",
            "location": { "kind": "posix", "path": "/tmp/repo" },
            "icon": Value::Null,
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("project");

    for (index, id) in ["t1", "t2"].into_iter().enumerate() {
        db.upsert_thread(
            &json!({
                "id": id, "projectId": "p1", "title": id, "agentKind": "claude",
                "config": {"model": "sonnet"}, "status": "idle", "attention": "none",
                "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z"
            }),
            index as i64,
            &events,
        )
        .expect("thread");
    }

    let (ctx_helper, token) = test_ctx(&db, &auth, &events, "helper");
    let env_helper = build_environment_descriptor(&ctx_helper);
    assert!(env_helper["capabilities"]["boundedReads"].is_object());
    assert!(env_helper["capabilities"]["runtimeHistoryNotices"].is_object());
    assert!(env_helper["capabilities"]["catalogMutations"].is_object());
    assert!(env_helper["capabilities"]["flatThreadReorder"].is_object());
    assert!(env_helper["capabilities"]["threadHistoryResume"].is_object());
    let device_workspace = if crate::device_workspace::live_preview_available() {
        json!({ "versions": [1], "livePreview": { "versions": [1], "modes": ["h264"] } })
    } else {
        json!({ "versions": [1] })
    };
    assert_eq!(
        env_helper["capabilities"]["deviceWorkspace"],
        device_workspace
    );
    assert!(env_helper["capabilities"]["experiments"].is_null());

    let (ctx_desktop, _) = test_ctx(&db, &auth, &events, "desktop");
    let env_desktop = build_environment_descriptor(&ctx_desktop);
    assert_eq!(env_desktop["hostMode"], json!("desktop"));
    assert_eq!(
        env_desktop["capabilities"]["deviceWorkspace"],
        device_workspace
    );
    assert_eq!(env_helper["hostMode"], json!("helper"));
    assert!(env_desktop["capabilities"]["experiments"].is_null());

    let headers = vec![
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];

    for query in [vec![], vec![("reads".to_owned(), "bounded-v1".to_owned())]] {
        let resp = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/snapshot",
                query: &query,
                headers: &headers,
                body: &[],
            },
            &ctx_desktop,
        )
        .expect("matched snapshot");
        assert_eq!(resp.status, 200);
        let body: Value = serde_json::from_slice(&resp.body).expect("json");
        assert!(body["snapshotSeq"].is_u64());
        assert!(body["snapshotEpoch"].is_string());
        assert!(body["runtimeSummariesByThread"].is_object());
        assert!(body["gitSummariesByThread"].is_object());
        assert_eq!(body["gitState"]["revision"], 0);
        assert!(body["gitState"]["pullRequestKeyByBranch"].is_object());
        assert!(body["updatedAt"].is_string());
        assert!(body["projects"][0].get("icon").is_none());
    }

    let page = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/snapshot",
            query: &[("threadLimit".to_owned(), "1".to_owned())],
            headers: &headers,
            body: &[],
        },
        &ctx_desktop,
    )
    .expect("matched legacy snapshot");
    assert_eq!(page.status, 200);
    let page: Value = serde_json::from_slice(&page.body).expect("page json");
    assert_eq!(page["threads"].as_array().expect("threads").len(), 1);
    assert_eq!(page["threads"][0]["id"], "t1");
    assert!(
        page["threadsNextCursor"]
            .as_str()
            .is_some_and(|cursor| !cursor.is_empty())
    );
    assert!(page["runtimeSummariesByThread"].is_object());

    let statuses = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/agent-statuses",
            query: &[],
            headers: &headers,
            body: &[],
        },
        &ctx_desktop,
    )
    .expect("matched agent statuses");
    assert_eq!(statuses.status, 200);
    let status_body: Value = serde_json::from_slice(&statuses.body).expect("status json");
    assert!(status_body["windows"].is_array());
    assert!(status_body["wsl"].is_array());
    assert!(status_body["updatedAt"].is_string());
}

#[test]
fn mcp_settings_read_command_compare_and_set_project_and_move_round_trip() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();

    db.upsert_project(
        &json!({
            "id": "smoke-project",
            "name": "project",
            "location": { "kind": "posix", "path": "/tmp/project" },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("project");

    let (ctx, token) = test_ctx(&db, &auth, &events, "desktop");
    let headers = vec![
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];

    // 1. compare-and-set-project adds smoke_external to project settings
    let external_srv = json!({
        "id": "srv-ext",
        "name": "smoke_external",
        "transport": {
            "type": "stdio",
            "command": "npx",
            "args": ["-y", "smoke-ext"],
            "env": { "API_KEY": "real-secret" }
        }
    });
    let cas_add = serde_json::to_vec(&json!({
        "kind": "compare-and-set-project",
        "scope": { "kind": "project", "projectId": "smoke-project" },
        "serverId": "srv-ext",
        "expected": Value::Null,
        "desired": external_srv,
    }))
    .expect("cas add body");
    let cas_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/settings/mcp-servers/command",
            query: &[],
            headers: &headers,
            body: &cas_add,
        },
        &ctx,
    )
    .expect("matched cas add");
    assert_eq!(cas_resp.status, 200);
    let cas_json: Value = serde_json::from_slice(&cas_resp.body).expect("cas json");
    assert_eq!(cas_json, json!({ "servers": [] }));

    // 2. GET /api/projects/smoke-project/settings returns smoke_external redacted
    let proj_settings = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/projects/smoke-project/settings",
            query: &[],
            headers: &headers,
            body: &[],
        },
        &ctx,
    )
    .expect("matched project settings");
    assert_eq!(proj_settings.status, 200);
    let proj_json: Value = serde_json::from_slice(&proj_settings.body).expect("proj json");
    assert_eq!(proj_json["mcpServers"][0]["name"], json!("smoke_external"));
    assert_eq!(
        proj_json["mcpServers"][0]["transport"]["env"]["API_KEY"],
        json!("«redacted»")
    );

    // 3. Stale expected conflicts with 409 mcp_project_edit_conflict
    let cas_conflict = serde_json::to_vec(&json!({
        "kind": "compare-and-set-project",
        "scope": { "kind": "project", "projectId": "smoke-project" },
        "serverId": "srv-ext",
        "expected": Value::Null,
        "desired": external_srv,
    }))
    .expect("cas conflict body");
    let conflict_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/settings/mcp-servers/command",
            query: &[],
            headers: &headers,
            body: &cas_conflict,
        },
        &ctx,
    )
    .expect("matched cas conflict");
    assert_eq!(conflict_resp.status, 409);

    // 4. move project -> global, then GET /api/settings/mcp-servers, then upsert with «redacted» secret preserved
    let move_body = serde_json::to_vec(&json!({
        "kind": "move",
        "source": { "kind": "project", "projectId": "smoke-project" },
        "destination": { "kind": "global" },
        "serverId": "srv-ext",
    }))
    .expect("move body");
    let move_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/settings/mcp-servers/command",
            query: &[],
            headers: &headers,
            body: &move_body,
        },
        &ctx,
    )
    .expect("matched move");
    assert_eq!(move_resp.status, 200);
    let move_json: Value = serde_json::from_slice(&move_resp.body).expect("move json");
    assert_eq!(move_json["servers"][0]["name"], json!("smoke_external"));
    assert_eq!(
        move_json["servers"][0]["transport"]["env"]["API_KEY"],
        json!("«redacted»")
    );

    let read_resp = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/settings/mcp-servers",
            query: &[],
            headers: &headers,
            body: &[],
        },
        &ctx,
    )
    .expect("matched read");
    assert_eq!(read_resp.status, 200);
    let read_json: Value = serde_json::from_slice(&read_resp.body).expect("read json");
    assert_eq!(read_json["servers"][0]["id"], json!("srv-ext"));

    let mut edited = read_json["servers"][0].clone();
    edited["name"] = json!("smoke_external_renamed");
    let upsert_body = serde_json::to_vec(&json!({
        "kind": "upsert",
        "scope": { "kind": "global" },
        "server": edited,
    }))
    .expect("upsert body");
    let upsert_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/settings/mcp-servers/command",
            query: &[],
            headers: &headers,
            body: &upsert_body,
        },
        &ctx,
    )
    .expect("matched upsert");
    assert_eq!(upsert_resp.status, 200);
    let stored_global = read_global_mcp_servers(None, &db).expect("stored global");
    assert_eq!(stored_global[0]["name"], json!("smoke_external_renamed"));
    assert_eq!(
        stored_global[0]["transport"]["env"]["API_KEY"],
        json!("real-secret")
    );

    // 5. Move back to project, then delete via compare-and-set-project desired: null
    let move_back = serde_json::to_vec(&json!({
        "kind": "move",
        "source": { "kind": "global" },
        "destination": { "kind": "project", "projectId": "smoke-project" },
        "serverId": "srv-ext",
    }))
    .expect("move back body");
    let move_back_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/settings/mcp-servers/command",
            query: &[],
            headers: &headers,
            body: &move_back,
        },
        &ctx,
    )
    .expect("matched move back");
    assert_eq!(move_back_resp.status, 200);

    let proj_settings_after = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/projects/smoke-project/settings",
            query: &[],
            headers: &headers,
            body: &[],
        },
        &ctx,
    )
    .expect("matched proj settings after");
    let proj_after_json: Value =
        serde_json::from_slice(&proj_settings_after.body).expect("proj after json");
    let cas_del = serde_json::to_vec(&json!({
        "kind": "compare-and-set-project",
        "scope": { "kind": "project", "projectId": "smoke-project" },
        "serverId": "srv-ext",
        "expected": proj_after_json["mcpServers"][0],
        "desired": Value::Null,
    }))
    .expect("cas del");
    let del_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/settings/mcp-servers/command",
            query: &[],
            headers: &headers,
            body: &cas_del,
        },
        &ctx,
    )
    .expect("matched cas del");
    assert_eq!(del_resp.status, 200);
    let proj_raw_final = read_project_raw(&db, "smoke-project").expect("final project");
    assert_eq!(proj_raw_final["mcpServers"], json!([]));
}

#[test]
fn memory_catalog_save_list_and_delete_round_trip() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();

    db.upsert_project(
        &json!({
            "id": "mem-project",
            "name": "project",
            "location": { "kind": "posix", "path": "/tmp/mem-project" },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .expect("project");

    let (ctx, token) = test_ctx(&db, &auth, &events, "desktop");
    let headers = vec![
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];

    let save_body = serde_json::to_vec(&json!({
        "action": "save",
        "entry": {
            "scope": "project",
            "projectId": "mem-project",
            "category": "project",
            "summary": "Use the fixture ledger",
            "body": "Use the fixture ledger",
            "polarity": "fact",
            "pinned": false,
        }
    }))
    .expect("save body");
    let save_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/memory/catalog",
            query: &[],
            headers: &headers,
            body: &save_body,
        },
        &ctx,
    )
    .expect("matched save");
    assert_eq!(save_resp.status, 200);
    let save_json: Value = serde_json::from_slice(&save_resp.body).expect("save json");
    assert_eq!(save_json["action"], json!("save"));
    let entry_id = save_json["result"]["id"]
        .as_str()
        .expect("saved id")
        .to_owned();

    let list_body = serde_json::to_vec(&json!({
        "action": "list",
        "projectId": "mem-project",
    }))
    .expect("list body");
    let list_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/memory/catalog",
            query: &[],
            headers: &headers,
            body: &list_body,
        },
        &ctx,
    )
    .expect("matched list");
    assert_eq!(list_resp.status, 200);
    let list_json: Value = serde_json::from_slice(&list_resp.body).expect("list json");
    assert_eq!(list_json["action"], json!("list"));
    assert_eq!(list_json["result"], json!([save_json["result"]]));

    let delete_body = serde_json::to_vec(&json!({
        "action": "delete",
        "id": entry_id,
    }))
    .expect("delete body");
    let delete_resp = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/memory/catalog",
            query: &[],
            headers: &headers,
            body: &delete_body,
        },
        &ctx,
    )
    .expect("matched delete");
    assert_eq!(delete_resp.status, 200);
    let delete_json: Value = serde_json::from_slice(&delete_resp.body).expect("delete json");
    assert_eq!(
        delete_json,
        json!({ "action": "delete", "result": { "ok": true } })
    );
}

#[test]
fn memory_catalog_refuses_stale_and_misscoped_edits() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();
    for id in ["p", "other"] {
        db.upsert_project(
            &json!({"id": id, "name": id,
                "location": {"kind": "posix", "path": format!("/tmp/{id}")},
                "createdAt": "2026-01-01T00:00:00.000Z"}),
            0,
            &events,
        )
        .expect("project");
    }
    let (ctx, token) = test_ctx(&db, &auth, &events, "desktop");
    let headers = [
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    let call = |body: Value| {
        let body = serde_json::to_vec(&body).expect("body");
        let response = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/memory/catalog",
                query: &[],
                headers: &headers,
                body: &body,
            },
            &ctx,
        )
        .expect("matched");
        let body: Value = serde_json::from_slice(&response.body).expect("json");
        (response.status, body)
    };
    let entry = json!({"scope": "project", "projectId": "p", "category": "project",
        "summary": "Use the ledger", "body": "Use the ledger", "polarity": "fact", "pinned": false});
    let save = |entry: &Value| call(json!({"action": "save", "entry": entry}));
    let (status, saved) = save(&entry);
    assert_eq!(status, 200, "{saved}");
    let id = saved["result"]["id"].as_str().expect("id").to_owned();
    let listed = || call(json!({"action": "list", "projectId": "p"})).1["result"].clone();
    let before = listed();

    let mut edit = entry.clone();
    edit["id"] = json!(id);
    for (change, status, code) in [
        (json!({"projectId": "other"}), 409, "memory_scope_conflict"),
        (
            json!({"scope": "global", "projectId": null, "category": "feedback"}),
            409,
            "memory_scope_conflict",
        ),
        (json!({"projectId": "gone"}), 404, "project_not_found"),
        (json!({"id": "deleted-elsewhere"}), 404, "memory_not_found"),
        (
            json!({"id": null, "projectId": null}),
            400,
            "invalid_memory_scope",
        ),
        (
            json!({"id": null, "scope": "global"}),
            400,
            "invalid_memory_scope",
        ),
    ] {
        let mut stale = edit.clone();
        for (key, value) in change.as_object().expect("change") {
            stale[key.as_str()] = value.clone();
        }
        if stale["id"].is_null() {
            stale.as_object_mut().expect("entry").remove("id");
        }
        let (got, body) = save(&stale);
        assert_eq!(
            (got, &body["error"]["code"]),
            (status, &json!(code)),
            "{stale}"
        );
        assert_eq!(listed(), before, "{stale}");
    }
    for action in ["list", "status"] {
        let (status, body) = call(json!({"action": action, "projectId": "gone"}));
        assert_eq!(status, 404, "{body}");
    }
    let (status, body) = call(json!({"action": "delete", "id": id, "projectId": "other"}));
    assert_eq!(
        (status, &body["error"]["code"]),
        (404, &json!("memory_not_found"))
    );
    assert_eq!(listed(), before);

    edit["summary"] = json!("Updated");
    edit["body"] = json!("Updated");
    let (status, body) = save(&edit);
    assert_eq!(
        (status, &body["result"]["summary"]),
        (200, &json!("Updated")),
        "{body}"
    );
    let delete = json!({"action": "delete", "id": id, "projectId": "p"});
    assert_eq!(call(delete.clone()).0, 200);
    assert_eq!(call(delete).0, 200);
    // Saving an entry that was deleted meanwhile must not bring it back.
    let (status, body) = save(&edit);
    assert_eq!(
        (status, &body["error"]["code"]),
        (404, &json!("memory_not_found"))
    );
    assert_eq!(listed(), json!([]));
}

#[test]
fn computer_use_available_in_root_checks_manifest_and_binary() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    assert!(!computer_use_available_in_root(
        root,
        "win32-x64",
        "poracode-computer-use.exe"
    ));

    std::fs::write(
        root.join("manifest.json"),
        r#"{"targets":["win32-x64","darwin-universal"]}"#,
    )
    .expect("write manifest");
    // Manifest declares win32-x64, but binary does not exist yet.
    assert!(!computer_use_available_in_root(
        root,
        "win32-x64",
        "poracode-computer-use.exe"
    ));
    // linux-arm64 is absent from targets.
    assert!(!computer_use_available_in_root(
        root,
        "linux-arm64",
        "poracode-computer-use"
    ));

    let bin_dir = root.join("win32-x64");
    std::fs::create_dir_all(&bin_dir).expect("mkdir");
    std::fs::write(bin_dir.join("poracode-computer-use.exe"), b"helper").expect("write helper");
    assert!(computer_use_available_in_root(
        root,
        "win32-x64",
        "poracode-computer-use.exe"
    ));
}

#[test]
fn computer_use_available_from_hostd_sibling_resources_layout() {
    let dir = tempfile::tempdir().expect("tempdir");
    let exe_dir = dir.path().join("resources").join("hostd").join("linux-x64");
    std::fs::create_dir_all(&exe_dir).expect("mkdir hostd exe dir");
    let cu_root = dir.path().join("resources").join("computer-use-helper");
    std::fs::create_dir_all(cu_root.join("linux-x64")).expect("mkdir cu target dir");
    std::fs::write(
        cu_root.join("manifest.json"),
        r#"{"targets":["linux-x64"]}"#,
    )
    .expect("write manifest");
    std::fs::write(
        cu_root.join("linux-x64").join("poracode-computer-use"),
        b"helper",
    )
    .expect("write binary");

    let resolved_root = exe_dir.join("..").join("..").join("computer-use-helper");
    assert!(computer_use_available_in_root(
        &resolved_root,
        "linux-x64",
        "poracode-computer-use"
    ));
}

#[test]
fn shell_snapshots_carry_the_host_workspaces_by_id_and_name() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();
    let settings = crate::settings_authority::SettingsAuthority::open(tmp.path()).expect("open");
    settings
        .update_subject(
            crate::settings_authority::SettingsSubject::Field {
                field: "workspaces".to_owned(),
            },
            Some(json!([{ "id": "w1", "name": "Work", "icon": "briefcase" }])),
            None,
            false,
        )
        .expect("write");
    let (mut ctx, _) = test_ctx(&db, &auth, &events, "standalone");
    ctx.settings = Some(&settings);
    let bounded = [("reads".to_owned(), "bounded-v1".to_owned())];
    for query in [&[][..], &bounded[..]] {
        let response = handle_shell_snapshot(
            &V3Request {
                method: "GET",
                path: "/api/snapshot",
                query,
                headers: &[],
                body: b"",
            },
            &ctx,
        );
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).expect("json");
        assert_eq!(body["workspaces"], json!([{ "id": "w1", "name": "Work" }]));
    }
}

#[test]
fn remote_profile_commands_write_the_profile_and_mask_its_secret() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let authority =
        crate::settings_authority::SettingsAuthority::open(tmp.path()).expect("settings");
    let events = EventBus::new();
    let (mut ctx, token) = test_ctx(&db, &auth, &events, "helper");
    ctx.settings = Some(&authority);
    ctx.base_dir = Some(tmp.path());
    let headers = [
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    let call = |method: &str, path: &str, body: &[u8]| {
        let response = dispatch_v3_api(
            &V3Request {
                method,
                path,
                query: &[],
                headers: &headers,
                body,
            },
            &ctx,
        )
        .expect("matched profile route");
        (
            response.status,
            String::from_utf8(response.body).expect("utf-8"),
        )
    };
    let create = json!({ "kind": "create", "payload": {
        "driver": "claude", "id": "work", "displayName": "Work",
        "config": { "configDir": "~/claude-work" },
        "environment": { "ANTHROPIC_API_KEY": { "value": "fixture-secret", "sensitive": true } },
    } });
    let path = "/api/settings/agent-profiles/command";
    let (status, reply) = call("POST", path, create.to_string().as_bytes());
    assert_eq!(status, 200, "{reply}");
    assert!(!reply.contains("fixture-secret") && !reply.contains("lc-safe"));
    let reply: Value = serde_json::from_str(&reply).expect("json");
    assert_eq!(reply["instance"]["id"], "work");
    assert_eq!(reply["profiles"]["work"]["driver"], "claude");

    let (status, listed) = call("GET", "/api/settings/agent-profiles", &[]);
    assert_eq!(status, 200);
    assert!(!listed.contains("fixture-secret") && !listed.contains("lc-safe"));

    let (status, error) = call("POST", path, create.to_string().as_bytes());
    assert_eq!(status, 409, "{error}");
    assert!(error.contains("profile_already_exists"));
}

#[test]
fn settings_responses_carry_only_the_remote_subset() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();
    let settings =
        crate::settings_authority::SettingsAuthority::open(tmp.path()).expect("settings");
    settings
        .patch(
            json!({
                "providerOrder": ["sample"],
                "mcpServers": [{"id": "srv", "name": "docs", "transport": {
                    "type": "stdio", "command": "node", "args": ["--api-key", "fake-arg-secret"]}}],
                "agentInstances": {"work": {"displayName": "fake-profile"}},
                "lastUsedProjectDirs": {"sample": "/fake/dir"},
                "providerConfigs": {"sample": {"token": "fake-config-secret"}},
                "privacy": {"usage": false},
                "newsLineEnabled": false,
            })
            .as_object()
            .cloned()
            .expect("object"),
            None,
            crate::settings_authority::SettingsWriteOptions::user_ui(),
        )
        .expect("seed");
    // Keys a patch cannot set, as the secret writer saves them.
    for (agent, key) in [("grok", "sdkApiKey"), ("grok-sdk", "sdkApiKey")] {
        settings
            .update_subject(
                crate::settings_authority::SettingsSubject::AgentSetting {
                    agent_kind: agent.to_owned(),
                    key: key.to_owned(),
                },
                Some(json!("fake-sealed-secret")),
                None,
                false,
            )
            .expect("seed secret");
    }
    let (mut ctx, token) = test_ctx(&db, &auth, &events, "helper");
    ctx.settings = Some(&settings);
    let headers = [
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    for (method, body) in [
        ("GET", b"".as_slice()),
        ("POST", br#"{"usage":{"autoRefresh":false}}"#.as_slice()),
    ] {
        let response = dispatch_v3_api(
            &V3Request {
                method,
                path: "/api/settings",
                query: &[],
                headers: &headers,
                body,
            },
            &ctx,
        )
        .expect("matched");
        assert_eq!(response.status, 200);
        let text = String::from_utf8_lossy(&response.body);
        assert!(!text.contains("fake-"), "{text}");
        let body: Value = serde_json::from_slice(&response.body).expect("json");
        let view = body["settings"].as_object().expect("settings");
        assert_eq!(view["providerOrder"], json!(["sample"]));
        assert_eq!(view["newsLineEnabled"], false);
        for hidden in [
            "mcpServers",
            "agentInstances",
            "lastUsedProjectDirs",
            "providerConfigs",
            "privacy",
        ] {
            assert!(!view.contains_key(hidden), "{hidden}");
        }
        for agent in ["grok", "grok-sdk"] {
            assert_eq!(view["agentSettings"][agent], json!({}), "{agent}");
        }
    }
}

#[test]
fn memory_catalog_reads_include_the_same_repository_from_another_clone() {
    let tmp = tempfile::tempdir().expect("tempdir");
    crate::host_memory::bind_test_repository(tmp.path());
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    db.upsert_project(
        &json!({"id": "p", "name": "P",
            "location": {"kind": kind, "path": tmp.path().to_string_lossy()},
            "createdAt": "2026-01-01T00:00:00.000Z"}),
        0,
        &events,
    )
    .expect("project");
    let bound = crate::host_memory::repo_key(&db, "p")
        .expect("key")
        .expect("bound");
    let at = "2026-01-01T00:00:00.000Z";
    let entry = json!({"id": "synced", "scope": "project", "projectId": "elsewhere",
        "repoKey": bound, "category": "project", "summary": "Use the ledger",
        "body": "Use the ledger", "confidence": 1.0, "polarity": "fact", "quote": null,
        "lockedByUser": true, "pinned": false, "archived": false, "usageCount": 0,
        "lastUsedAt": null, "createdAt": at, "updatedAt": at, "source": "user"});
    db.execute_op("upsert_memory_entry", &json!({ "entry": entry }))
        .expect("synced");

    let (ctx, token) = test_ctx(&db, &auth, &events, "desktop");
    let headers = [
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    let call = |action: &str| {
        let body = json!({"action": action, "projectId": "p"});
        let body = serde_json::to_vec(&body).expect("body");
        let response = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/memory/catalog",
                query: &[],
                headers: &headers,
                body: &body,
            },
            &ctx,
        )
        .expect("matched");
        serde_json::from_slice::<Value>(&response.body).expect("json")["result"].clone()
    };

    assert_eq!(call("list")[0]["id"], "synced");
    assert_eq!(call("status")["entryCount"], 1);
}

#[test]
fn memory_catalog_refuses_actions_its_contract_does_not_list() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let (svc, _lease) = crate::durable::tests::test_services(&tmp.path().join("host"));
    let (db, events) = crate::durable::tests::shared_state(&svc);
    let (ctx, token) = test_ctx(&db, &auth, &events, "desktop");
    let headers = [
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    for body in [
        json!({"action": "undo", "id": "run", "now": "2026-01-01T00:00:00.000Z"}),
        json!({"action": "thread-mode", "threadId": "t", "mode": "off"}),
        json!({"action": "suggestions"}),
    ] {
        let request = V3Request {
            method: "POST",
            path: "/api/memory/catalog",
            query: &[],
            headers: &headers,
            body: &serde_json::to_vec(&body).expect("body"),
        };
        let response = dispatch_v3_api(&request, &ctx).expect("matched");
        assert_eq!(response.status, 400, "{body}");
    }
}
