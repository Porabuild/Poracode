#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;
use crate::auth::OPERATOR_SCOPES;
use std::collections::HashSet;

pub(super) fn test_ctx<'a>(
    db: &'a EmbeddedDb,
    auth: &'a AuthStore,
    events: &'a EventBus,
) -> V3DispatchContext<'a> {
    V3DispatchContext {
        owner_generation: "gen-1",
        desktop_id: "desk-1",
        host_label: "Test Host",
        host_mode: "helper",
        app_version: "1.0.0",
        http_base_url: "http://127.0.0.1:8080",
        ws_base_url: "ws://127.0.0.1:8080/ws",
        direct_loopback_peer: true,
        forwards: None,
        environments: None,
        db: Some(db),
        auth: Some(auth),
        settings: None,
        events,
        native_supervisor: None,
        supervisor_bridge: None,
        supervisor_sessions: None,
        provider_dispatcher: None,
        base_dir: None,
        durable: None,
        uploads: None,
        local_images: None,
        image_store: None,
        uptime_ms: 100,
        requests_total: 1,
        ws_active: 0,
        helpers: None,
        service_support: None,
        native_requests: None,
        host_capabilities: None,
        computer_use: None,
    }
}

pub(super) fn mint_token(auth: &AuthStore, scopes: &[&str]) -> String {
    let (pairing, _, _) = auth
        .mint_pairing_with_options(
            crate::auth::PairingOptions {
                scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
                label: Some("test".to_owned()),
                ttl_ms: crate::auth::PAIRING_TTL_MS,
                ephemeral: false,
                session_ttl_ms: None,
            },
            false,
        )
        .expect("mint pairing");
    let exchanged = auth
        .exchange_pairing(&pairing, None, None)
        .expect("exchange");
    exchanged["accessToken"]
        .as_str()
        .expect("access token")
        .to_owned()
}

#[test]
fn untrusted_launch_overrides_are_rejected_at_each_launch_boundary() {
    for key in ["commandOverride", "argsOverride", "env", "extra"] {
        let launch = json!({(key): null, "threadId": "t"});
        assert!(has_untrusted_launch_overrides("startThread", &launch));
        assert!(has_untrusted_launch_overrides(
            "ensureThreadRunning",
            &launch
        ));
        assert!(has_untrusted_launch_overrides(
            "controlThreadExecution",
            &json!({"action":"start", "launch":launch}),
        ));
        assert!(!has_untrusted_launch_overrides("sendThreadInput", &launch));
    }
    assert!(!has_untrusted_launch_overrides(
        "startThread",
        &json!({"threadId":"t","config":{"env":{"SAFE":"value"}}}),
    ));
}

#[test]
fn agents_in_a_projects_distribution_are_listed_with_their_commands_on_request() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = EventBus::new();
    for (id, distro, disabled) in [
        ("a", "Ubuntu", false),
        ("b", "Ubuntu", false),
        ("c", "Debian", true),
    ] {
        db.upsert_project(
            &json!({"id":id, "name":id, "disabled":disabled,
                "location":{"kind":"wsl", "distro":distro, "linuxPath":"/work",
                    "uncPath":format!(r"\\wsl.localhost\{distro}\work")},
                "createdAt":"2026-01-01T00:00:00.000Z"}),
            0,
            &events,
        )
        .expect("project");
    }
    let row = |kind: &str, command: &str| json!({"kind":kind, "capabilities":{"fast":true, "slashCommands":[{"name":command}]}});
    let statuses = json!({"windows":[row("one", "here")], "wsl":[row("two", "there")],
        "fromCache":true});
    let (bridge, requests) =
        crate::supervisor_bridge::fake::supervisor(move |_, _| Ok(statuses.clone()));
    let mut ctx = test_ctx(&db, &auth, &events);
    ctx.supervisor_bridge = Some(&bridge);
    let token = mint_token(&auth, &OPERATOR_SCOPES);
    let headers = [
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    let get = |path: &str, query: &[(String, String)]| {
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
        .expect("route");
        let body: Value = serde_json::from_slice(&response.body).expect("json");
        (response.status, body)
    };

    let (status, all) = get("/api/agent-statuses", &[]);
    assert_eq!(status, 200);
    let command = &all["wsl"][0]["capabilities"]["slashCommands"][0];
    assert_eq!(command["name"], "there");
    let omit = [("slashCommands".to_owned(), "0".to_owned())];
    let (_, slim) = get("/api/agent-statuses", &omit);
    for environment in ["windows", "wsl"] {
        let capabilities = &slim[environment][0]["capabilities"];
        assert_eq!(*capabilities, json!({"fast":true}), "{environment}");
    }
    assert_eq!(
        get("/api/agents/two/slash-commands", &[]),
        (200, json!({"kind":"two", "commands":[{"name":"there"}]}))
    );
    let (status, missing) = get("/api/agents/three/slash-commands", &[]);
    assert_eq!(status, 404, "{missing}");
    // Detection looks only into the distributions it is given.
    let asked: Vec<_> = requests.try_iter().collect();
    assert_eq!(asked.len(), 4);
    for (method, payload) in asked {
        assert_eq!(method, "getAgentStatuses");
        assert_eq!(payload, json!({"wslDistros":["Ubuntu"]}));
    }
}

#[test]
fn raw_attachment_upload_returns_readable_thread_paths() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = EventBus::new();
    let images = Mutex::new(LocalImages::default());
    let mut ctx = test_ctx(&db, &auth, &events);
    ctx.local_images = Some(&images);
    ctx.base_dir = Some(dir.path());
    let token = mint_token(&auth, &OPERATOR_SCOPES);
    let headers = [
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            "content-type".to_owned(),
            "application/octet-stream".to_owned(),
        ),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    let upload = |body: &[u8]| {
        dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/files/attachment",
                query: &[
                    ("threadId".to_owned(), "thread-1".to_owned()),
                    ("name".to_owned(), "clipboard.png".to_owned()),
                ],
                headers: &headers,
                body,
            },
            &ctx,
        )
        .expect("attachment route")
    };
    let thread = dir.path().join("attachments").join("thread-1");
    for (name, bytes) in [
        ("clipboard.png", b"\x89PNG\r\n\x1a\n\0"),
        ("clipboard (2).png", b"\x89PNG\r\n\x1a\n\xff"),
    ] {
        let response = upload(bytes);
        assert_eq!(response.status, 200, "{:?}", response.error_message());
        let result: Value = serde_json::from_slice(&response.body).expect("json");
        let path = result["path"].as_str().expect("path");
        assert_eq!(
            Path::new(path).canonicalize().unwrap(),
            thread.join(name).canonicalize().unwrap()
        );
        let preview = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/files/image",
                query: &[("path".to_owned(), path.to_owned())],
                headers: &headers,
                body: &[],
            },
            &ctx,
        )
        .expect("image route");
        assert_eq!(preview.status, 200);
        assert_eq!(preview.body, bytes);
    }
    assert_eq!(upload(&vec![0; 20 * 1024 * 1024 + 1]).status, 413);
}

#[test]
fn chunked_attachment_upload_advertises_host_limits_and_acknowledges_cancel() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = EventBus::new();
    let uploads = Mutex::new(Uploads::default());
    let mut ctx = test_ctx(&db, &auth, &events);
    ctx.base_dir = Some(dir.path());
    let capability = |ctx: &V3DispatchContext<'_>| {
        session::build_environment_descriptor(ctx)["capabilities"]["chunkedAttachmentUpload"].take()
    };
    assert!(capability(&ctx).is_null());
    ctx.uploads = Some(&uploads);
    assert_eq!(
        capability(&ctx),
        json!({
            "versions": [1, 2], "chunkBytes": 4194304, "maxBytes": 2147483648_u64, "maxParallelChunks": 4
        })
    );
    let token = mint_token(&auth, &OPERATOR_SCOPES);
    let post = |path: &str, body: &[u8]| {
        let response = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path,
                query: &[],
                headers: &[
                    ("authorization".to_owned(), format!("Bearer {token}")),
                    (
                        REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                        crate::REMOTE_PROTOCOL_VERSION.to_string(),
                    ),
                ],
                body,
            },
            &ctx,
        )
        .expect("upload route");
        assert_eq!(response.status, 200);
        serde_json::from_slice::<Value>(&response.body).expect("json")
    };
    let created = post(
        "/api/files/attachment-uploads",
        br#"{"threadId":"t","name":"video.mp4","size":25000000,"chunkBytes":1}"#,
    );
    assert_eq!(created["chunkBytes"], capability(&ctx)["chunkBytes"]);
    let id = created["uploadId"].as_str().expect("upload id");
    assert_eq!(
        post(&format!("/api/files/attachment-uploads/{id}/cancel"), &[]),
        json!({"ok":true})
    );
}

#[test]
fn clients_get_the_answers_they_act_on() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = EventBus::new();
    let uploads = std::sync::Mutex::new(crate::managed_upload::Uploads::default());
    let mut ctx = test_ctx(&db, &auth, &events);
    ctx.base_dir = Some(dir.path());
    ctx.uploads = Some(&uploads);
    let token = mint_token(&auth, &OPERATOR_SCOPES);
    let send = |method: &str, path: &str, body: &[u8]| {
        let response = dispatch_v3_api(
            &V3Request {
                method,
                path,
                query: &[],
                headers: &[
                    ("authorization".to_owned(), format!("Bearer {token}")),
                    (
                        REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                        crate::REMOTE_PROTOCOL_VERSION.to_string(),
                    ),
                ],
                body,
            },
            &ctx,
        )
        .expect("route");
        let body: Value = serde_json::from_slice(&response.body).expect("json");
        (response.status, body)
    };
    for (path, body, status, code) in [
        (
            "/api/files/attachment-uploads",
            br#"{"threadId":"t","name":"a","size":2147483649}"#.as_slice(),
            413,
            "attachment_too_large",
        ),
        (
            "/api/files/attachment-uploads",
            b"{}",
            400,
            "invalid_attachment",
        ),
        (
            "/api/v1/thread-runtime/start",
            b"{}",
            400,
            "thread_runtime_selection_unsupported",
        ),
        ("/api/threads/start", b"{}", 400, "invalid_request"),
    ] {
        let (got, reply) = send("POST", path, body);
        assert_eq!(
            (got, reply["error"]["code"].as_str()),
            (status, Some(code)),
            "{path}"
        );
    }

    // A host with nothing saved still says how it behaves.
    let settings = send("GET", "/api/settings", b"").1["settings"].take();
    assert_eq!(settings["autoMarkDoneOnPrMerge"], true);
    assert_eq!(settings["autoArchiveDoneAfterDays"], 3);
    assert_eq!(settings["searchExclude"]["**/node_modules"], true);
}

#[test]
fn paired_worktree_preparation_accepts_only_registered_secondary_checkouts() {
    use std::sync::Arc;
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    let checkout = dir.path().join("checkout");
    std::fs::create_dir(&repo).unwrap();
    for args in [
        vec!["init", "-b", "main"],
        vec![
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "--allow-empty",
            "-m",
            "fixture",
        ],
        vec!["worktree", "add", "-b", "test", checkout.to_str().unwrap()],
    ] {
        let result = std::process::Command::new("git")
            .current_dir(&repo)
            .args(args)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = Arc::new(EventBus::new());
    let supervisor = crate::native_supervisor::NativeSupervisor::new_direct(
        dir.path().join("home"),
        db.clone(),
        events.clone(),
        Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(db.clone())),
        Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
    );
    let mut ctx = test_ctx(&db, &auth, &events);
    ctx.native_supervisor = Some(&supervisor);
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    db.upsert_project(
        &json!({
            "id":"p","name":"Repo","location":{"kind":kind,"path":repo},
            "createdAt":"2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .unwrap();
    let token = mint_token(&auth, &OPERATOR_SCOPES);
    let prepare = |path: &std::path::Path, command_id: &str| {
        dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/threads/work/command",
                query: &[],
                headers: &[
                    ("authorization".to_owned(), format!("Bearer {token}")),
                    (
                        REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                        crate::REMOTE_PROTOCOL_VERSION.to_string(),
                    ),
                    (REMOTE_COMMAND_ID_HEADER.to_owned(), command_id.to_owned()),
                ],
                body: &serde_json::to_vec(
                    &json!({"kind":"prepare-worktree","projectId":"p","worktreePath":path}),
                )
                .unwrap(),
            },
            &ctx,
        )
        .unwrap()
        .status
    };
    assert_eq!(prepare(&repo, "main"), 400);
    assert_eq!(prepare(dir.path(), "outside"), 400);
    assert_eq!(prepare(&checkout, "linked"), 200);
    assert_eq!(prepare(&checkout, "linked"), 200);
    assert_eq!(prepare(&repo, "linked"), 409);
    #[cfg(unix)]
    {
        let aliases = tempfile::tempdir().unwrap();
        let alias = aliases.path().join("via-link");
        std::os::unix::fs::symlink(dir.path(), &alias).unwrap();
        assert_eq!(prepare(&alias.join("repo"), "alias-main"), 400);
        assert_eq!(prepare(&alias, "alias-outside"), 400);
        assert_eq!(prepare(&alias.join("checkout"), "alias-linked"), 200);
        // No recorded rows yet, so only the Git worktree list can match.
        let moved = dir.path().join("moved");
        std::fs::rename(&checkout, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &checkout).unwrap();
        assert_eq!(prepare(&checkout, "git-replaced"), 400);
        std::fs::remove_file(&checkout).unwrap();
        std::fs::rename(&moved, &checkout).unwrap();

        let nested = checkout.join("packages/api");
        std::fs::create_dir_all(&nested).unwrap();
        let row = serde_json::from_value(json!({
            "worktreePath":checkout,"repositoryId":"one","projectId":"p",
            "name":"one","locationKind":"posix","sourcePath":repo,"checkoutPath":nested,
            "branch":"test","createdByUs":true,"state":"ready",
        }))
        .unwrap();
        db.save_worktree_repositories(&[row]).unwrap();
        assert_eq!(prepare(&alias.join("checkout"), "registered"), 200);
        let packages = checkout.join("packages");
        std::fs::rename(&packages, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &packages).unwrap();
        assert_eq!(prepare(&checkout, "nested-replaced"), 400);
        std::fs::remove_file(&packages).unwrap();
        std::fs::rename(&moved, &packages).unwrap();

        std::fs::rename(&checkout, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &checkout).unwrap();
        assert_eq!(prepare(&checkout, "replaced"), 400);
        assert_eq!(prepare(&moved, "redirected"), 400);
    }
}

#[test]
fn runtime_routes_admit_only_explicit_launches_and_reopen_the_saved_owner() {
    let dir = tempfile::tempdir().unwrap();
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap();
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = EventBus::new();
    let ctx = test_ctx(&db, &auth, &events);
    let token = mint_token(&auth, &OPERATOR_SCOPES);
    let post = |path: &str, body: Value| {
        let request = V3Request {
            method: "POST",
            path,
            query: &[],
            headers: &[
                ("authorization".to_owned(), format!("Bearer {token}")),
                (
                    REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                    crate::REMOTE_PROTOCOL_VERSION.to_string(),
                ),
            ],
            body: &serde_json::to_vec(&body).unwrap(),
        };
        let response = dispatch_v3_api(&request, &ctx).unwrap();
        (
            response.status,
            serde_json::from_slice::<Value>(&response.body).unwrap(),
        )
    };
    let loc = json!({"kind":"posix","path":dir.path()});
    db.upsert_project(
        &json!({"id":"p","name":"Repo","location":loc,"createdAt":"2026-01-01"}),
        0,
        &events,
    )
    .unwrap();
    db.execute_op("upsert_thread",&json!({"thread":{"id":"t","projectId":"p","title":"Draft","agentKind":"test","config":{"model":"m","runtimeVariant":"one"},"status":"inactive","attention":"none","presentationMode":"gui","createdAt":"2026-01-01","updatedAt":"2026-01-01"},"sortOrder":1})).unwrap();
    let request = json!({"threadId":"t","initialSize":{"cols":80,"rows":24},"agentKind":"test","config":{"runtimeVariant":"one","model":"m"},"projectLocation":loc,"projectId":"p","prompt":""});
    let crew = |version: u8| {
        json!({"version":version,"policy":"crew-only","roles":[
            {"id":"r","label":"R","selection":{"agentKind":"test","model":"m"}}]})
    };
    for (plain, versioned, op) in [
        (
            "/api/threads/start",
            "/api/v1/thread-runtime/start",
            "start",
        ),
        (
            "/api/threads/t/command",
            "/api/v1/thread-runtime/t/command",
            "command",
        ),
        (
            "/api/git/call",
            "/api/v1/thread-runtime/procedure",
            "startThread",
        ),
        (
            "/api/git/call",
            "/api/v1/thread-runtime/procedure",
            "ensureThreadRunning",
        ),
    ] {
        let wrap = |mut payload: Value| match op {
            "start" => payload,
            "command" => {
                payload["kind"] = json!("start");
                payload
            }
            _ => json!({"procedure":op,"payload":payload}),
        };
        for config in [
            json!({"model":"m","runtimeVariant":"one"}),
            json!({"model":"m","crew":crew(2)}),
            json!({"model":"m","crew":crew(3)}),
        ] {
            let mut explicit = request.clone();
            explicit["config"] = config;
            let (status, error) = post(plain, wrap(explicit));
            assert_eq!(status, 400, "{op}: {error}");
            assert_eq!(
                error["error"]["code"],
                "thread_runtime_selection_unsupported"
            );
        }
        for config in [
            json!({"model":"m"}),
            json!({"model":"m","crew":crew(1)}),
            json!({"model":"m","crew":{"version":4}}),
        ] {
            let mut legacy = request.clone();
            legacy["config"] = config;
            let (status, error) = post(versioned, wrap(legacy));
            assert_eq!(status, 400, "{op}: {error}");
            assert_eq!(
                error["error"]["code"],
                "thread_runtime_selection_unsupported"
            );
        }
        if matches!(op, "start" | "ensureThreadRunning") {
            let mut other_session = request.clone();
            other_session["ensureRunning"] = json!(true);
            other_session["sessionRef"] =
                json!({"providerSessionId":"not-owned","discoveredAt":"2026-01-01"});
            let (status, error) = post(versioned, wrap(other_session));
            assert_eq!(status, 409, "{error}");
            assert_eq!(error["error"]["code"], "unsupported_runtime_selection");
            for (agent, variant) in [("test", "other"), ("another", "one")] {
                let mut reopen = request.clone();
                reopen["ensureRunning"] = json!(true);
                reopen["config"]["runtimeVariant"] = json!(variant);
                reopen["agentKind"] = json!(agent);
                let (status, error) = post(versioned, wrap(reopen));
                assert_eq!(status, 409, "{op}: {error}");
                assert_eq!(error["error"]["code"], "unsupported_runtime_selection");
            }
        }
        let mut matched = request.clone();
        if op == "start" {
            matched["ensureRunning"] = json!(true);
        }
        let (status, error) = post(versioned, wrap(matched));
        if op == "command" {
            // Combined start has already persisted the thread before it dispatches.
            assert_eq!(status, 409, "{error}");
            assert_eq!(error["error"]["code"], "command_outcome_uncertain");
            let saved = db.execute_op("read_thread", &json!({"id":"t"})).unwrap();
            assert_eq!(saved["config"]["runtimeVariant"], "one");
        } else {
            assert_eq!(
                status, 503,
                "admitted {op} must reach unattached supervisor: {error}"
            );
        }
    }
    for (path, other) in [
        ("/api/v1/thread-runtime/t/command", json!({"kind":"delete"})),
        (
            "/api/v1/thread-runtime/procedure",
            json!({"procedure":"getProviderUsage","payload":request}),
        ),
    ] {
        let (_, error) = post(path, other);
        assert_eq!(
            error["error"]["code"],
            "thread_runtime_selection_unsupported"
        );
    }
    assert!(db.thread_exists("t"));
}

#[test]
fn every_start_route_answers_a_launch_that_never_ran_as_a_definite_refusal() {
    use std::sync::Arc;

    let dir = tempfile::tempdir().unwrap();
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = Arc::new(EventBus::new());
    let supervisor = crate::native_supervisor::NativeSupervisor::new_direct(
        dir.path().join("home"),
        db.clone(),
        events.clone(),
        Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(db.clone())),
        Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
    );
    let token = mint_token(&auth, &OPERATOR_SCOPES);
    let post = |path: &str, body: Value, id: &str| {
        let mut ctx = test_ctx(&db, &auth, &events);
        ctx.native_supervisor = Some(&supervisor);
        let request = V3Request {
            method: "POST",
            path,
            query: &[],
            headers: &[
                ("authorization".to_owned(), format!("Bearer {token}")),
                (
                    REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                    crate::REMOTE_PROTOCOL_VERSION.to_string(),
                ),
                (REMOTE_COMMAND_ID_HEADER.to_owned(), id.to_owned()),
            ],
            body: &serde_json::to_vec(&body).unwrap(),
        };
        let response = dispatch_v3_api(&request, &ctx).unwrap();
        (
            response.status,
            serde_json::from_slice::<Value>(&response.body).unwrap(),
        )
    };
    let location = json!({"kind":"posix","path":dir.path()});
    db.upsert_project(
        &json!({"id":"p","name":"Repo","location":location,"createdAt":"2026-01-01T00:00:00.000Z"}),
        0,
        &events,
    )
    .unwrap();
    let create = json!({"kind":"create","projectId":"p","title":"Draft",
        "agentKind":"missing-provider","config":{"model":"default"},"presentationMode":"terminal"});
    let (status, created) = post("/api/threads/t/command", create, "draft");
    assert_eq!(status, 200, "{created}");
    let launch = json!({"threadId":"t","initialSize":{"cols":80,"rows":24},"projectLocation":location,"agentKind":"missing-provider",
        "config":{"model":"default"},"presentationMode":"terminal","prompt":"hello"});

    let mut new_thread = launch.clone();
    new_thread["kind"] = json!("start");
    new_thread["projectId"] = json!("p");
    let procedure = json!({"procedure":"startThread","payload":launch});
    let mut reopen = launch.clone();
    reopen["prompt"] = json!("");
    reopen["ensureRunning"] = json!(true);
    for (path, body, id) in [
        ("/api/threads/start", launch.clone(), "a"),
        ("/api/threads/t/command", new_thread, "b"),
        ("/api/git/call", procedure, "c"),
        ("/api/threads/start", reopen, "d"),
    ] {
        let (status, error) = post(path, body.clone(), id);
        assert_eq!(status, 422, "{path} {error}");
        assert_eq!(error["error"]["code"], "thread_launch_failed", "{path}");
        let saved = db.execute_op("read_thread", &json!({"id":"t"})).unwrap();
        assert_eq!(saved["status"], "error", "{path}");
        assert_eq!(saved["errorMessage"], error["error"]["message"], "{path}");
    }

    db.update_shared_settings(
        &json!({"hostResourceAdmission": {"maxActiveAgentSessions": 1}}),
        None,
        &events,
    )
    .unwrap();
    // One agent already running fills the limit.
    let shell = if cfg!(windows) { "cmd.exe" } else { "/bin/sh" };
    let mut running = launch.clone();
    running["threadId"] = json!("other");
    running["commandOverride"] = json!(shell);
    running["prompt"] = json!("");
    supervisor
        .dispatch_thread_command("startThread", &running)
        .map_err(crate::native_supervisor::sessions::ThreadCommandError::into_message)
        .unwrap();
    for (path, id) in [("/api/threads/start", "e"), ("/api/git/call", "f")] {
        let body = if path == "/api/git/call" {
            json!({"procedure":"startThread","payload":launch})
        } else {
            launch.clone()
        };
        let (status, error) = post(path, body.clone(), id);
        assert_eq!(status, 429, "{path} {error}");
        assert_eq!(error["error"]["code"], "host_resource_busy");
        let (_, replay) = post(path, body, id);
        assert_eq!(replay["error"]["code"], "command_failed", "{path}");
    }
}

#[test]
fn paired_thread_receipts_distinguish_refused_input_from_uncertain_delivery() {
    use std::sync::Arc;

    let dir = tempfile::tempdir().unwrap();
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = Arc::new(EventBus::new());
    let supervisor = crate::native_supervisor::NativeSupervisor::new_direct(
        dir.path().join("home"),
        db.clone(),
        events.clone(),
        Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(db.clone())),
        Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
    );
    let token = mint_token(&auth, &OPERATOR_SCOPES);
    let post = |path: &str, body: Value, id: &str, attached: bool| {
        let mut ctx = test_ctx(&db, &auth, &events);
        ctx.native_supervisor = attached.then_some(&supervisor);
        let request = V3Request {
            method: "POST",
            path,
            query: &[],
            headers: &[
                ("authorization".to_owned(), format!("Bearer {token}")),
                (
                    REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                    crate::REMOTE_PROTOCOL_VERSION.to_string(),
                ),
                (REMOTE_COMMAND_ID_HEADER.to_owned(), id.to_owned()),
            ],
            body: &serde_json::to_vec(&body).unwrap(),
        };
        let response = dispatch_v3_api(&request, &ctx).unwrap();
        (
            response.status,
            serde_json::from_slice::<Value>(&response.body).unwrap(),
        )
    };
    let location = json!({"kind":"posix","path":dir.path()});
    db.upsert_project(
        &json!({
            "id":"p","name":"Repo","location":location,"createdAt":"2026-01-01T00:00:00.000Z"
        }),
        0,
        &events,
    )
    .unwrap();
    let create = json!({"kind":"create","projectId":"p","title":"Draft",
        "agentKind":"missing-provider","config":{"model":"default"},"presentationMode":"gui"});
    let (status, created) = post("/api/threads/unloaded/command", create, "draft", true);
    assert_eq!(status, 200, "{created}");
    let launch = json!({"threadId":"unloaded","initialSize":{"cols":80,"rows":24},"projectLocation":location,
        "agentKind":"missing-provider","config":{"model":"default"},"presentationMode":"gui","prompt":"hello"});
    let (status, error) = post("/api/threads/start", launch.clone(), "launch", true);
    assert_eq!(status, 422, "{error}");
    assert_eq!(error["error"]["code"], "thread_launch_failed");
    let (_, replay) = post("/api/threads/start", launch, "launch", true);
    assert_eq!(replay["error"]["code"], "command_failed");

    let path = "/api/threads/unloaded/send";
    // Phone clients refuse a list holding a thread without a model.
    let bare = json!({"prompt":"hello","config":{}});
    assert_eq!(post(path, bare, "send-0", true).0, 400);
    let start = json!({"kind":"start","projectId":"p","agentKind":"claude","config":{},
        "prompt":"hello","presentationMode":"gui"});
    let command = "/api/threads/no-model/command";
    assert_eq!(post(command, start, "start-0", true).0, 400);
    let body = json!({"prompt":"hello","config":{"model":"default"}});
    let (status, error) = post(path, body.clone(), "send-1", true);
    assert_eq!(status, 422);
    assert_eq!(error["error"]["code"], "unknown_thread_session");
    assert_eq!(
        error["error"]["message"],
        "Unknown thread session: unloaded"
    );
    let (status, replay) = post(path, body.clone(), "send-1", true);
    assert_eq!(status, 409);
    assert_eq!(replay["error"]["code"], "command_failed");
    let (_, conflict) = post(
        path,
        json!({"prompt":"other","config":{"model":"default"}}),
        "send-1",
        true,
    );
    assert_eq!(conflict["error"]["code"], "command_id_conflict");

    assert!(post(path, body.clone(), "send-2", false).0 >= 500);
    let (_, unknown) = post(path, body.clone(), "send-2", true);
    assert_eq!(unknown["error"]["code"], "command_outcome_uncertain");

    // A pre-upgrade send could have completed with a null supervisor reply.
    db.execute_op(
        "complete_remote_command",
        &json!({"commandId":"send-2","response":null}),
    )
    .unwrap();
    assert_eq!(post(path, body, "send-2", true), (200, json!({"ok":true})));
}

#[test]
fn project_commands_bind_receipts_and_never_announce_an_unreadable_catalog() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("state.sqlite");
    let db = EmbeddedDb::open(&path).unwrap();
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = EventBus::new();
    let ctx = test_ctx(&db, &auth, &events);
    for id in ["p", "other"] {
        db.upsert_project(
            &json!({"id":id,"name":id,"location":{"kind":"posix","path":dir.path()},
                "createdAt":"2026-01-01T00:00:00.000Z"}),
            0,
            &events,
        )
        .unwrap();
    }
    let scopes = ["session:read", "session:operate", "projects:manage"];
    let (first, second) = (mint_token(&auth, &scopes), mint_token(&auth, &scopes));
    let (_, published) = events.subscribe();
    let post = |token: &str, id: &str, model: &str| {
        let request = V3Request {
            method: "POST",
            path: "/api/projects/command",
            query: &[],
            headers: &[
                ("authorization".to_owned(), format!("Bearer {token}")),
                (
                    REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                    crate::REMOTE_PROTOCOL_VERSION.to_string(),
                ),
                (REMOTE_COMMAND_ID_HEADER.to_owned(), id.to_owned()),
            ],
            body: &serde_json::to_vec(&json!({"kind":"set-draft-config","projectId":"p",
                "lastDraftConfig":{"agentKind":"sample","model":model}}))
            .unwrap(),
        };
        let response = dispatch_v3_api(&request, &ctx).unwrap();
        (
            response.status,
            serde_json::from_slice::<Value>(&response.body).unwrap(),
        )
    };
    let announced = || {
        published
            .try_iter()
            .filter(|(_, text)| text.contains("remote-projects-changed"))
            .count()
    };
    let applied = post(&first, "c1", "a");
    assert_eq!(applied.0, 200, "{}", applied.1);
    assert_eq!(announced(), 1);
    assert_eq!(post(&first, "c1", "a"), applied);
    assert_eq!(
        post(&first, "c1", "b").1["error"]["code"],
        "command_id_conflict"
    );
    assert_eq!(
        post(&second, "c1", "a").1["error"]["code"],
        "command_id_conflict"
    );

    rusqlite::Connection::open(&path)
        .unwrap()
        .execute("UPDATE projects SET name=X'ff' WHERE id='other'", [])
        .unwrap();
    assert_eq!(post(&first, "c2", "b").0, 500);
    assert_eq!(announced(), 0);
    assert_eq!(
        post(&first, "c2", "b").1["error"]["code"],
        "command_outcome_uncertain"
    );
}

#[test]
fn forwarding_requires_authorization_and_a_configured_registry() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = EventBus::new();
    let ctx = test_ctx(&db, &auth, &events);
    let body = br#"{"targetPort":3000}"#;
    let request = V3Request {
        method: "POST",
        path: "/api/ports/forward",
        query: &[],
        headers: &[],
        body,
    };
    assert_eq!(dispatch_v3_api(&request, &ctx).expect("route").status, 401);
    let token = mint_token(&auth, &["ports:forward"]);
    let headers = vec![
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    let request = V3Request {
        headers: &headers,
        ..request
    };
    assert_eq!(dispatch_v3_api(&request, &ctx).expect("route").status, 503);
    let enter = V3Request {
        method: "GET",
        path: "/forward/01234567-89ab-4cde-8f01-23456789abcd/enter",
        query: &[],
        headers: &[],
        body: &[],
    };
    assert_eq!(dispatch_v3_api(&enter, &ctx).expect("route").status, 503);
    let query = vec![("fwt".to_owned(), "invalid".to_owned())];
    let enter = V3Request {
        query: &query,
        ..enter
    };
    assert_eq!(dispatch_v3_api(&enter, &ctx).expect("route").status, 503);
}

#[test]
fn browser_forward_capability_and_entry_availability_follow_registry_and_ingress() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
    let auth = std::sync::Arc::new(AuthStore::open(&dir.path().join("auth.json")));
    let events = EventBus::new();
    let forwards = crate::forward_registry::ForwardRegistry::new(
        std::sync::Arc::clone(&auth),
        std::net::SocketAddr::from(([127, 0, 0, 1], 8080)),
    )
    .expect("registry");
    let mut ctx = test_ctx(&db, &auth, &events);
    assert!(
        session::build_environment_descriptor(&ctx)["capabilities"]
            .get("browserForward")
            .is_none()
    );
    ctx.forwards = Some(&forwards);
    assert_eq!(
        session::build_environment_descriptor(&ctx)["capabilities"]["browserForward"]["versions"],
        json!([1])
    );
    let request = V3Request {
        method: "GET",
        path: "/forward/01234567-89ab-4cde-8f01-23456789abcd/enter",
        query: &[],
        headers: &[],
        body: &[],
    };
    assert_eq!(dispatch_v3_api(&request, &ctx).expect("route").status, 503);
    forwards
        .set_direct_origin(Some(crate::relay_client::RelayForwardOrigin {
            base_url: "https://apps.example.test".to_owned(),
            owner_id: "a".repeat(24),
        }))
        .expect("origin");
    assert_eq!(dispatch_v3_api(&request, &ctx).expect("route").status, 400);
    let headers = vec![("x-poracode-relay-request".to_owned(), "1".to_owned())];
    let relay_request = V3Request {
        headers: &headers,
        ..request
    };
    assert_eq!(
        dispatch_v3_api(&relay_request, &ctx).expect("route").status,
        503
    );
}

#[test]
fn route_manifest_matches_remote_contract() {
    let contract = generated_contract();
    let routes = contract["routes"].as_array().expect("routes");
    assert_eq!(V3_ROUTES.len(), routes.len());
    let mut ids = HashSet::new();
    for route in V3_ROUTES {
        assert!(ids.insert(route.id), "duplicate route id: {}", route.id);
        let expected = routes
            .iter()
            .find(|r| r["id"] == route.id)
            .expect("route in remote contract");
        let auth = match route.auth {
            AuthMode::Public => "public",
            AuthMode::Bearer => "bearer",
            AuthMode::BearerOrQuery => "bearer-or-query",
            AuthMode::PairingToken => "pairing-token",
            AuthMode::ForwardEnterToken => "forward-enter-token",
        };
        assert_eq!(expected["method"], route.method, "{}", route.id);
        assert_eq!(expected["path"], route.template, "{}", route.id);
        assert_eq!(expected["auth"], auth, "{}", route.id);
        assert_eq!(expected["scopes"], json!(route.scopes), "{}", route.id);
        assert_eq!(
            expected["scopeResolution"] == "procedure-defined",
            route.procedure_defined_scopes,
            "{}",
            route.id
        );
    }
}

fn generated_contract() -> Value {
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../protocol/remote/v3/generated/ir.json");
    serde_json::from_slice(&std::fs::read(path).expect("remote v3 contract"))
        .expect("valid contract")
}

#[test]
fn native_supervisor_owns_every_remote_procedure() {
    use std::sync::Arc;
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("fixture db"));
    let supervisor = crate::native_supervisor::NativeSupervisor::new_direct(
        tmp.path().join("home"),
        Arc::clone(&db),
        Arc::new(EventBus::new()),
        Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(db)),
        Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
    );
    for procedure in generated_contract()["procedures"]
        .as_array()
        .expect("procedures")
    {
        let name = procedure["name"].as_str().expect("procedure name");
        assert!(
            supervisor.handles_method(name),
            "no native handler for {name}"
        );
    }
}

#[test]
fn literal_routes_win_over_parameterized_routes() {
    let (m1, _) = match_route("POST", "/api/threads/start").expect("threads/start");
    assert_eq!(m1.id, "thread-start-existing");

    let (m2, p2) = match_route("POST", "/api/threads/t1/command").expect("threads/t1/command");
    assert_eq!(m2.id, "thread-command");
    assert_eq!(p2.get("threadId").map(String::as_str), Some("t1"));

    let (m3, _) = match_route("GET", "/api/schedules/runs").expect("schedules/runs");
    assert_eq!(m3.id, "schedule-runs-read");

    let (m4, _) = match_route("POST", "/api/devices/duo").expect("devices/duo");
    assert_eq!(m4.id, "device-create-duo");
}

#[test]
fn enforces_scopes_and_protocol_version_mismatch_across_groups() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&tmp.path().join("auth.json"));
    let events = EventBus::new();
    let ctx = test_ctx(&db, &auth, &events);

    let read_only_token = mint_token(&auth, &["session:read"]);
    let full_token = mint_token(&auth, &OPERATOR_SCOPES);

    // 1. Missing bearer -> 401
    let r1 = dispatch_v3_api(
        &V3Request {
            method: "GET",
            path: "/api/settings",
            query: &[],
            headers: &[],
            body: &[],
        },
        &ctx,
    )
    .expect("matched");
    assert_eq!(r1.status, 401);

    // 2. Missing scope -> 403
    let r2 = dispatch_v3_api(
        &V3Request {
            method: "POST",
            path: "/api/settings",
            query: &[],
            headers: &[
                (
                    "authorization".to_owned(),
                    format!("Bearer {read_only_token}"),
                ),
                (
                    REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                    crate::REMOTE_PROTOCOL_VERSION.to_string(),
                ),
            ],
            body: br#"{"themeMode":"dark"}"#,
        },
        &ctx,
    )
    .expect("matched");
    assert_eq!(r2.status, 403);

    // 3. Stale or missing protocol version on writer route -> 409 protocol_version_mismatch
    for (method, path, body) in [
        (
            "POST",
            "/api/settings",
            br#"{"themeMode":"dark"}"#.as_slice(),
        ),
        (
            "POST",
            "/api/threads/t1/send",
            br#"{"prompt":"hi"}"#.as_slice(),
        ),
        (
            "POST",
            "/api/schedules/command",
            br#"{"kind":"run-now","id":"s1"}"#.as_slice(),
        ),
        ("POST", "/api/devices/duo", b"".as_slice()),
    ] {
        let r = dispatch_v3_api(
            &V3Request {
                method,
                path,
                query: &[],
                headers: &[
                    ("authorization".to_owned(), format!("Bearer {full_token}")),
                    (REMOTE_PROTOCOL_VERSION_HEADER.to_owned(), "12".to_owned()),
                ],
                body,
            },
            &ctx,
        )
        .expect("matched");
        assert_eq!(r.status, 409, "expected 409 for {method} {path}");
        let body_val: Value = serde_json::from_slice(&r.body).expect("json");
        assert_eq!(body_val["error"]["code"], "protocol_version_mismatch");
    }
}

#[test]
fn error_message_extracts_nested_and_top_level_messages() {
    let nested = V3Response::error(500, "worktree_remove_failed", "Expected branch X, got Y");
    assert_eq!(
        nested.error_message().as_deref(),
        Some("Expected branch X, got Y")
    );

    let top_level = V3Response::json(400, json!({ "message": "Top-level detail" }));
    assert_eq!(
        top_level.error_message().as_deref(),
        Some("Top-level detail")
    );

    let missing = V3Response::json(500, json!({ "ok": false }));
    assert_eq!(missing.error_message(), None);
}

/// App controls and scheduled runs send through the host's own dispatch.
#[test]
fn host_sends_wait_for_the_thread_that_is_being_reverted() {
    use crate::desktop_ipc::supervisor_launcher::ThreadProcedureLock;
    let held = ThreadProcedureLock::new(
        "rollbackThreadConversation",
        &json!({ "threadId": "reverting-from-host" }),
    )
    .expect("exclusive");
    let guard = held.guard();
    let (done, finished) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            for thread in ["another-host-thread", "reverting-from-host"] {
                let payload = json!({ "threadId": thread, "prompt": "hi" });
                let _ = crate::native_supervisor::dispatch_native_or_bridge(
                    None,
                    None,
                    "sendThreadInput",
                    payload,
                );
                done.send(thread).expect("report");
            }
        });
        let wait = std::time::Duration::from_secs(5);
        assert_eq!(
            finished.recv_timeout(wait).expect("other"),
            "another-host-thread"
        );
        assert!(
            finished
                .recv_timeout(std::time::Duration::from_millis(200))
                .is_err()
        );
        drop(guard);
        assert_eq!(
            finished.recv_timeout(wait).expect("sent"),
            "reverting-from-host"
        );
    });
}

#[test]
fn remote_sends_wait_for_the_thread_that_is_being_reverted() {
    use crate::desktop_ipc::supervisor_launcher::ThreadProcedureLock;
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = EventBus::new();
    // What a checkpoint revert holds while it rewinds the conversation.
    let held = ThreadProcedureLock::new(
        "rollbackThreadConversation",
        &json!({ "threadId": "reverting-thread" }),
    )
    .expect("exclusive");
    let guard = held.guard();
    let (done, finished) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let ctx = test_ctx(&db, &auth, &events);
            let send = |thread: &str| {
                let payload = json!({ "threadId": thread, "prompt": "hi" });
                let _ = ctx.call_supervisor("sendThreadInput", payload);
                done.send(thread.to_owned()).expect("report");
            };
            send("another-thread");
            send("reverting-thread");
        });
        let wait = std::time::Duration::from_secs(5);
        assert_eq!(
            finished.recv_timeout(wait).expect("other"),
            "another-thread"
        );
        assert!(
            finished
                .recv_timeout(std::time::Duration::from_millis(200))
                .is_err()
        );
        drop(guard);
        assert_eq!(
            finished.recv_timeout(wait).expect("sent"),
            "reverting-thread"
        );
    });
}

#[test]
fn internal_failures_reach_remote_clients_without_their_detail() {
    use std::sync::Arc;

    let dir = tempfile::tempdir().unwrap();
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = Arc::new(EventBus::new());
    let supervisor = crate::native_supervisor::NativeSupervisor::new_direct(
        dir.path().join("home"),
        db.clone(),
        events.clone(),
        Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(db.clone())),
        Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
    );
    let token = mint_token(&auth, &OPERATOR_SCOPES);
    let mut ctx = test_ctx(&db, &auth, &events);
    ctx.native_supervisor = Some(&supervisor);
    let location = json!({"kind":"posix","path":dir.path().join("private-checkout")});
    // Registered but missing on disk, so the failure names the path.
    db.upsert_project(
        &json!({"id":"p","name":"Repo","location":location,
            "createdAt":"2026-01-01T00:00:00.000Z"}),
        0,
        &events,
    )
    .unwrap();
    let body = serde_json::to_vec(&json!({"procedure":"readProjectFile",
        "payload":{"projectLocation":location,"path":"notes.md"}}))
    .unwrap();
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
    .unwrap();
    assert!(response.status >= 500, "{}", response.status);
    let text = String::from_utf8(response.body.clone()).unwrap();
    let body: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(body["error"]["code"], "supervisor_bridge_error", "{text}");
    assert_eq!(body["error"]["message"], "The supervisor request failed.");
    assert!(!text.contains("private-checkout"), "{text}");
}

#[test]
fn worded_refusals_and_conflicts_keep_their_message() {
    for (status, code, message) in [
        (409, "file_save_conflict", FILE_SAVE_CONFLICT_MESSAGE),
        (
            409,
            "execution_retirement_unconfirmed",
            "Previous thread execution retirement was not confirmed. Thread history is preserved; wait for the previous process to finish and retry, restart Poracode (or reboot if the prior executor crashed), or start a new thread.",
        ),
        (422, "thread_launch_failed", "sign in required"),
        (422, "unknown_thread_session", "Unknown thread session: t1"),
        (
            500,
            "worktree_remove_failed",
            "Cannot remove the main worktree.",
        ),
        (
            422,
            "thread_transfer_failed",
            "Thread has no settled history.",
        ),
        (
            429,
            "host_resource_busy",
            "host_resource_busy: one agent is running",
        ),
        (
            502,
            "supervisor_bridge_error",
            "Git is not installed or not on PATH.",
        ),
        (
            502,
            "supervisor_bridge_error",
            "The selected WSL project folder is unavailable.",
        ),
    ] {
        let response = public_errors::withhold_internal_detail(
            "test",
            V3Response::error(status, code, message),
        );
        assert_eq!(response.error_message().as_deref(), Some(message), "{code}");
    }
    for (status, code) in [
        (500, "database_error"),
        (502, "supervisor_bridge_error"),
        (500, "thread_transfer_failed"),
        (503, "git_admission_queue_full"),
    ] {
        let response = public_errors::withhold_internal_detail(
            "test",
            V3Response::error(status, code, "C:\\Users\\someone\\repo: locked"),
        );
        assert_eq!(response.status, status);
        let message = response.error_message().unwrap();
        assert!(!message.contains("someone"), "{code}: {message}");
    }
}

#[test]
fn github_failures_reach_the_client_as_a_reason_without_other_detail() {
    let shown = |detail: &str| {
        let response = public_errors::withhold_internal_detail(
            "test",
            map_supervisor_reply_error("ghPollPullRequests", detail),
        );
        assert_eq!(response.status, 502, "{detail}");
        response.error_message().expect("message")
    };
    let token = format!("ghp_{}", "a".repeat(36));
    let no_access = "None of the signed-in GitHub accounts can access acme/app.js. Run \"gh auth login\" with an account that can, or check the remote.";
    let signed_out =
        "Couldn't access the GitHub account \"octo-cat\". Run \"gh auth login\" and try again.";
    for (detail, reason) in [
        (no_access, no_access),
        (signed_out, signed_out),
        (
            "GraphQL: Could not resolve to a Repository with the name 'acme/app'. (repository)",
            "The current GitHub account can't access acme/app, or it doesn't exist.",
        ),
        (
            "HTTP 403: API rate limit exceeded for user ID 1.",
            "GitHub's rate limit was reached. Try again later.",
        ),
        (
            "error connecting to api.github.com\ncheck your internet connection",
            "Source host request failed. Check its connection and login.",
        ),
        (
            "Post \"https://api.github.com/graphql\": dial tcp: connection refused",
            "Source host request failed. Check its connection and login.",
        ),
        (
            "a pull request for branch \"qa/one\" into branch \"main\" already exists:",
            "A pull request for qa/one already exists.",
        ),
        (
            "failed to create review: GraphQL: Review Can not approve your own pull request (addPullRequestReview)",
            "GitHub: Can not approve your own pull request.",
        ),
        (
            "GraphQL: Pull Request is still a draft (mergePullRequest)",
            "GitHub: Pull Request is still a draft.",
        ),
        (
            "GraphQL: Could not resolve to a PullRequest with the number of 999. (repository.pullRequest)",
            "GitHub: Could not resolve to a PullRequest with the number of 999.",
        ),
        (
            "gh: Must have admin rights to Repository. (HTTP 403)",
            "GitHub: Must have admin rights to Repository.",
        ),
        (
            "X Cannot update PR branch due to conflicts",
            "GitHub: Cannot update PR branch due to conflicts.",
        ),
        (
            "X Pull request acme/app#4 is not mergeable: the base branch policy prohibits the merge.",
            "This pull request can't be merged: the base branch policy prohibits the merge.",
        ),
        (
            "failed to update https://github.com/acme/app/pull/4: 'no-label' not found",
            "GitHub has no \"no-label\" in this repository.",
        ),
    ] {
        assert_eq!(shown(detail), reason);
        assert_eq!(
            shown(&format!("{detail}\n/Users/someone/private {token}")),
            reason
        );
    }
    // The source-control code's own refusals say what to do next.
    for own in [
        "The pull request head changed or is unavailable. Refresh and review it before merging.",
        "GitHub CLI (gh) is not installed or not on PATH. Install it from https://cli.github.com",
        "GitHub CLI is not authenticated. Run \"gh auth login\" in the terminal.",
        "This operation is not supported by the gitea integration. Open the review on its source host.",
        "Source control command gh failed. Check its installation and host login.",
        "Source host git.acme.dev returned HTTP 502.",
    ] {
        assert_eq!(shown(own), own);
    }
    // Another subsystem's failure is not GitHub's.
    let other = map_supervisor_reply_error("sendThreadInput", "API rate limit exceeded for org 1");
    assert_eq!(
        public_errors::withhold_internal_detail("test", other).error_message(),
        Some("The supervisor request failed.".to_owned())
    );
    // Anything else a tool said is still withheld.
    assert_eq!(
        shown("fatal: not a git repository: /Users/someone/private"),
        "The supervisor request failed."
    );
}

#[test]
fn git_worktree_failures_reach_the_client_without_host_paths_or_secrets() {
    let shown = |method: &str, detail: &str| {
        let response = public_errors::withhold_internal_detail(
            "git-call",
            map_supervisor_reply_error(method, detail),
        );
        let body: Value = serde_json::from_slice(&response.body).expect("json");
        let code = body["error"]["code"].as_str().expect("code").to_owned();
        let message = response.error_message().expect("message");
        (response.status, code, message)
    };
    let token = format!("ghp_{}", "a".repeat(36));
    for (method, detail, expected_status, expected_message) in [
        (
            "gitAddWorktree",
            "Cannot remove the main worktree.",
            422,
            "Cannot remove the main worktree.",
        ),
        (
            "gitAddWorktree",
            "Git worktree failed: fatal: invalid reference: HEAD",
            422,
            "This repository has no commits yet. Make an initial commit first.",
        ),
        (
            "gitSwitchBranch",
            "Git checkout failed: fatal: Not a valid object name: 'HEAD'.",
            422,
            "This repository has no commits yet. Make an initial commit first.",
        ),
        (
            "gitUnstageAll",
            "Git reset failed: fatal: Not a valid object name HEAD~999",
            422,
            "The selected branch or commit name is not valid.",
        ),
        (
            "gitGetRangeDiff",
            "Git diff failed: fatal: Not a valid object name 'HEAD^2'",
            422,
            "The selected branch or commit name is not valid.",
        ),
        (
            "gitAddWorktree",
            "Git worktree failed: fatal: invalid reference: origin/missing-branch",
            422,
            "Git could not find branch or commit \"origin/missing-branch\".",
        ),
        (
            "gitAddWorktree",
            "Git worktree failed: fatal: invalid reference: /Users/someone/private",
            422,
            "Git could not find the selected branch or commit.",
        ),
        (
            "gitAddWorktree",
            "Git worktree failed: fatal: invalid reference: ../etc/passwd",
            422,
            "Git could not find the selected branch or commit.",
        ),
        (
            "gitAddWorktree",
            "Git worktree failed: fatal: a branch named 'poracode/swift-fox' already exists",
            422,
            "A branch named \"poracode/swift-fox\" already exists.",
        ),
        (
            "gitAddWorktree",
            r"Git worktree failed: fatal: 'feature/x' is already used by worktree at 'C:\Users\someone\.poracode\worktrees\repo\x'",
            422,
            "Branch \"feature/x\" is already checked out in another worktree.",
        ),
        (
            "gitAddWorktree",
            r"Git worktree failed: fatal: 'C:\Users\someone\.poracode\worktrees\repo\x' already exists",
            422,
            "The target directory already exists.",
        ),
        (
            "gitAddWorktree",
            r"Git worktree failed: error: unable to create file C:\Users\someone\very\long\path: Filename too long
fatal: Could not reset index file to revision 'HEAD'.",
            500,
            "A file path in this repository exceeds the system path length limit. Enable OS long paths or choose a shorter worktree location.",
        ),
        (
            "gitSwitchBranch",
            "Git checkout failed: fatal: Could not reset index file to revision 'HEAD'.",
            500,
            "Git could not check out all files. Check the host log for details.",
        ),
        (
            "gitAddWorktree",
            r"Git worktree failed: fatal: detected dubious ownership in repository at 'C:/Users/someone/repo'",
            422,
            "Git refused to open this repository because of folder ownership (safe.directory).",
        ),
        (
            "gitAddWorktree",
            r"Git worktree failed: fatal: Unable to create 'C:/Users/someone/repo/.git/index.lock': File exists.",
            500,
            "Another Git process is holding a lock in this repository. Wait for it to finish or remove the stale lock file.",
        ),
        (
            "gitPush",
            "Git push failed: git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
            422,
            "Git could not authenticate with the remote repository. Check your SSH key or credentials.",
        ),
        (
            "cloneRepo",
            "Git clone failed: fatal: Could not read from remote repository.",
            422,
            "Git could not authenticate with the remote repository. Check your SSH key or credentials.",
        ),
        (
            "resolveWslProjectParent",
            r#"Unable to resolve home directory for WSL distro "Ubuntu-24.04""#,
            422,
            r#"Could not resolve the home directory for WSL distribution "Ubuntu-24.04"."#,
        ),
        (
            "relocateProject",
            "WSL execution is only supported on Windows hosts",
            422,
            "WSL projects are only supported on Windows.",
        ),
        (
            "gitAddWorktree",
            r"Failed to create worktree directory C:\Users\someone\.poracode\worktrees: Access is denied. (os error 5)",
            422,
            "The worktree directory could not be created. Check your worktree location setting and permissions.",
        ),
        (
            "gitAddWorktree",
            r"Failed to create worktree directory /Volumes/ReadOnly/.poracode/worktrees: Read-only file system",
            422,
            "The worktree directory could not be created. Check your worktree location setting and permissions.",
        ),
        (
            "gitCommit",
            r"Git commit failed: error: open('C:\Users\someone\repo\file.txt'): Permission denied",
            500,
            "Permission denied while running Git. Check folder permissions or programs locking files in the checkout.",
        ),
        (
            "gitAddWorktree",
            "Git stash failed: No space left on device\nCannot save the current worktree state",
            500,
            "Not enough disk space to complete the Git operation.",
        ),
        (
            "createExperimentWorktrees",
            "Git worktree failed: post-checkout hook failed with exit code 1",
            500,
            "A Git hook failed and stopped the operation.",
        ),
        (
            "gitAddWorktree",
            "Git worktree failed: git timed out after 240000ms",
            500,
            "Git worktree timed out.",
        ),
        (
            "gitAddWorktree",
            "Git worktree failed: wsl.exe timed out after 240000ms",
            500,
            "Git worktree timed out.",
        ),
        (
            "gitAddWorktree",
            r"Failed to record frozen source metadata: Permission denied. Rollback left worktree at C:\Users\someone\wt: Access is denied",
            500,
            "The Git operation failed and automatic rollback did not complete cleanly. Refresh and check for leftover branches or worktrees.",
        ),
        (
            "gitPull",
            "Git pull failed: No space left on device\nPull did not complete. Your local changes remain in a Poracode stash.",
            500,
            "Pull did not complete. Your local changes remain in a Poracode stash.",
        ),
        (
            "gitSwitchBranch",
            r"Git checkout failed: Permission denied\nThe other worktree stays detached: C:\Users\someone\wt",
            500,
            "The Git operation failed, and the other worktree remains detached. Refresh the repository before retrying.",
        ),
    ] {
        let (status, code, message) = shown(method, detail);
        assert_eq!(status, expected_status, "{method}: {detail}");
        assert_eq!(code, "git_request_failed", "{method}: {detail}");
        assert_eq!(message, expected_message, "{method}: {detail}");
        assert!(!message.contains("someone"), "{message}");

        // Extra path / credential noise never leaks through rebuilt sentences.
        let noisy = format!("{detail}\nC:\\Users\\someone\\secret {token}");
        let (_, _, noisy_message) = shown(method, &noisy);
        assert!(!noisy_message.contains("someone"), "{noisy_message}");
        assert!(!noisy_message.contains(&token), "{noisy_message}");
    }

    // Overlong ref captures fall through to the generic safe message instead of echoing unbounded text.
    let overlong_ref = "a".repeat(201);
    let (status, code, overlong_message) = shown(
        "gitAddWorktree",
        &format!("Git worktree failed: fatal: invalid reference: {overlong_ref}"),
    );
    assert_eq!(status, 422);
    assert_eq!(code, "git_request_failed");
    assert_eq!(
        overlong_message,
        "Git could not find the selected branch or commit."
    );

    // Unrecognized supervisor errors still stay withheld without leaking paths or secrets.
    let (status, code, hidden) = shown(
        "gitAddWorktree",
        &format!(r"C:\Users\someone\private unexpected error {token}"),
    );
    assert_eq!(status, 502);
    assert_eq!(code, "supervisor_bridge_error");
    assert_eq!(hidden, "The supervisor request failed.");

    // Non-Git methods and filesystem watchers do not expose Git failure patterns.
    for method in [
        "sendThreadInput",
        "gitWatchProject",
        "gitWatchWorktrees",
        "gitUnwatchProject",
    ] {
        let (status, code, other) = shown(
            method,
            "Git worktree failed: fatal: invalid reference: HEAD",
        );
        assert_eq!(status, 502, "{method}");
        assert_eq!(code, "supervisor_bridge_error", "{method}");
        assert_eq!(other, "The supervisor request failed.", "{method}");
    }
}

#[test]
fn database_text_is_withheld_and_tool_output_loses_its_credentials() {
    let shown = |code: &str, message: &str| {
        public_errors::withhold_internal_detail("test", V3Response::error(409, code, message))
            .error_message()
            .expect("message")
    };
    assert_eq!(
        shown(
            "SQLITE_CONSTRAINT_FOREIGNKEY",
            "FOREIGN KEY constraint failed"
        ),
        "The host database operation failed."
    );
    let token = format!("ghp_{}", "a".repeat(36));
    let message = shown(
        "experiment_worktree_failed",
        &format!("fatal: https://user:hunter2@example.test/r.git {token} is locked"),
    );
    assert_eq!(
        message,
        "fatal: https://[redacted]@example.test/r.git [redacted] is locked"
    );
}

#[test]
fn the_host_log_keeps_failure_text_only_without_its_secrets() {
    assert_eq!(
        public_errors::loggable("git push failed: connection refused"),
        "git push failed: connection refused"
    );
    let token = format!("ghp_{}", "a".repeat(36));
    let line = public_errors::loggable(&format!(
        "fatal: https://user:hunter2@example.test/r.git password=hunter3 {token}"
    ));
    for secret in ["hunter2", "hunter3", token.as_str()] {
        assert!(!line.contains(secret), "{line}");
    }
}

#[test]
fn served_images_are_sandboxed_and_host_paths_are_revalidated() {
    let dir = tempfile::tempdir().unwrap();
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap();
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = EventBus::new();
    let ctx = test_ctx(&db, &auth, &events);
    let token = mint_token(&auth, &OPERATOR_SCOPES);
    let root = std::fs::canonicalize(dir.path()).unwrap();
    let svg = root.join("chart.svg");
    std::fs::write(&svg, "<svg xmlns=\"http://www.w3.org/2000/svg\"/>").unwrap();
    let get = |etag: Option<&str>| {
        let mut headers = vec![
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ];
        if let Some(etag) = etag {
            headers.push(("if-none-match".to_owned(), etag.to_owned()));
        }
        dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/files/image",
                query: &[("path".to_owned(), svg.to_string_lossy().into_owned())],
                headers: &headers,
                body: &[],
            },
            &ctx,
        )
        .unwrap()
    };
    let header = |response: &V3Response, name: &str| {
        response
            .headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.clone())
    };

    let first = get(None);
    assert_eq!(first.status, 200);
    assert_eq!(first.cache_control.as_deref(), Some("private, no-cache"));
    assert_eq!(
        header(&first, "content-security-policy").unwrap(),
        "sandbox"
    );
    assert_eq!(header(&first, "x-content-type-options").unwrap(), "nosniff");
    assert_eq!(
        header(&first, "content-disposition").unwrap(),
        "attachment; filename=\"image.svg\""
    );
    assert_eq!(header(&first, "vary").unwrap(), "Authorization, Origin");

    let etag = header(&first, "etag").unwrap();
    let unchanged = get(Some(&etag));
    assert_eq!((unchanged.status, unchanged.body.len()), (304, 0));

    std::fs::write(
        &svg,
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"2\"/>",
    )
    .unwrap();
    let rewritten = get(Some(&etag));
    assert_eq!(rewritten.status, 200);
    assert_ne!(header(&rewritten, "etag").unwrap(), etag);
}

#[test]
fn a_burst_of_local_images_releases_every_finished_read() {
    let dir = tempfile::tempdir().unwrap();
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap();
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = EventBus::new();
    let images = std::sync::Mutex::new(crate::local_image::LocalImages::default());
    let mut ctx = test_ctx(&db, &auth, &events);
    ctx.local_images = Some(&images);
    let token = mint_token(&auth, &OPERATOR_SCOPES);
    let headers = vec![
        ("authorization".to_owned(), format!("Bearer {token}")),
        (
            REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
            crate::REMOTE_PROTOCOL_VERSION.to_string(),
        ),
    ];
    let png = dir.path().join("shot.png");
    std::fs::write(&png, b"image bytes").unwrap();
    // More reads than the store keeps open at once, well inside its idle expiry.
    for read in 1..=40 {
        let response = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/files/image",
                query: &[("path".to_owned(), png.to_string_lossy().into_owned())],
                headers: &headers,
                body: &[],
            },
            &ctx,
        )
        .unwrap();
        assert_eq!(response.status, 200, "read {read}");
    }
}

#[test]
fn live_option_pickers_overlay_only_their_own_providers_row() {
    let entries = serde_json::json!({
        "a": { "agentKind": "sample", "options": [{ "id": "web" }] },
        "b": { "agentKind": "other", "options": [{ "id": "web" }] },
    });
    let mut rows = vec![
        serde_json::json!({ "id": "a", "agentKind": "sample" }),
        serde_json::json!({ "id": "b", "agentKind": "sample" }),
        serde_json::json!({ "id": "c", "agentKind": "sample" }),
    ];
    session::apply_session_config(entries.as_object().expect("entries"), &mut rows);
    assert_eq!(
        rows[0]["sessionConfigOptions"],
        serde_json::json!([{ "id": "web" }])
    );
    assert!(rows[1].get("sessionConfigOptions").is_none());
    assert!(rows[2].get("sessionConfigOptions").is_none());
}

#[test]
fn the_automation_reads_show_unread_runs_unless_asked_otherwise() {
    let dir = tempfile::tempdir().unwrap();
    let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap();
    let auth = AuthStore::open(&dir.path().join("auth.json"));
    let events = EventBus::new();
    let ctx = test_ctx(&db, &auth, &events);
    let token = mint_token(&auth, &OPERATOR_SCOPES);
    for path in ["/api/automations", "/api/schedules/inbox"] {
        let read = |query: &[(String, String)]| {
            let request = V3Request {
                method: "GET",
                path,
                query,
                headers: &[
                    ("authorization".to_owned(), format!("Bearer {token}")),
                    (
                        REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                        crate::REMOTE_PROTOCOL_VERSION.to_string(),
                    ),
                ],
                body: b"",
            };
            dispatch_v3_api(&request, &ctx).unwrap()
        };
        let plain = read(&[]);
        assert_eq!(plain.status, 200, "{path}");
        let unread = read(&[("filter".to_owned(), "unread".to_owned())]);
        assert_eq!(plain.body, unread.body, "{path}");
    }
}

#[test]
fn busy_refusals_are_worded_for_clients_and_say_when_to_retry() {
    let answer = |response| public_errors::withhold_internal_detail("test", response);
    let retry_after = |response: &V3Response| {
        response
            .headers
            .iter()
            .find(|(name, _)| name == "Retry-After")
            .map(|(_, value)| value.clone())
    };

    let busy = answer(map_supervisor_reply_error(
        "startThread",
        "host_resource_busy: Active agent session limit (2) reached.",
    ));
    assert_eq!(busy.status, 429);
    let body: Value = serde_json::from_slice(&busy.body).unwrap();
    assert_eq!(body["error"]["code"], "host_resource_busy");
    assert_eq!(
        body["error"]["message"],
        "Active agent session limit (2) reached."
    );
    assert_eq!(retry_after(&busy).as_deref(), Some("1"));

    for (message, seconds) in [
        (
            "git_admission_queue_full: Git process admission queue is full (class short, units 1).",
            "10",
        ),
        (
            "git_admission_queue_full: Git process admission queue is full (class checkout, units 1).",
            "60",
        ),
        (
            "git_admission_wait_timeout: Git process admission timed out after 60000ms (class long, units 1).",
            "60",
        ),
    ] {
        let refused = answer(map_supervisor_reply_error("gitFetch", message));
        assert_eq!(refused.status, 503);
        assert_eq!(
            refused.error_message().as_deref(),
            Some("Git work is temporarily unavailable. Retry the operation.")
        );
        assert_eq!(retry_after(&refused).as_deref(), Some(seconds), "{message}");
    }

    for code in ["persistence_contaminated", "persistence_unavailable"] {
        let refused = answer(V3Response::error(
            503,
            code,
            "Runtime history is unavailable.",
        ));
        assert_eq!(retry_after(&refused).as_deref(), Some("1"), "{code}");
    }
    // Waiting does not repair these.
    for response in [
        V3Response::error(429, "host_resource_policy_unavailable", "No policy."),
        V3Response::error(409, "runtime_history_notice_unsupported", "Unsupported."),
    ] {
        assert_eq!(retry_after(&answer(response)), None);
    }
}

#[test]
fn require_config_model_rejects_unrecognized_mode_values() {
    for valid in [
        json!({ "config": { "model": "m" } }),
        json!({ "config": { "model": "m", "mode": "agent" } }),
        json!({ "config": { "model": "m", "mode": "plan" } }),
        json!({ "config": { "model": "m", "mode": "autopilot" } }),
    ] {
        assert!(require_config_model(&valid, true).is_ok(), "{valid}");
    }
    for invalid in [
        json!({ "config": { "model": "m", "mode": "auto" } }),
        json!({ "config": { "model": "m", "mode": "" } }),
        json!({ "config": { "model": "m", "mode": null } }),
        json!({ "config": { "model": "m", "mode": 123 } }),
    ] {
        let err = require_config_model(&invalid, true).unwrap_err();
        assert_eq!(err.status, 400, "{invalid}");
        let body: Value = serde_json::from_slice(&err.body).unwrap();
        assert_eq!(body["error"]["code"], "invalid_request", "{invalid}");
    }
}
