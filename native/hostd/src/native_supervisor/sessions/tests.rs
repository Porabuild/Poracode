use super::*;

mod delegation;

#[test]
fn user_message_preserves_image_attachments_and_file_mentions() {
    let path = r"C:\attachments\draft-123\Image 1.png";
    let segments = json!([
        {"kind":"attachment","path":path,"mimeType":"image/png"},
        {"kind":"text","content":"Compare with "},
        {"kind":"file","path":"reference.png"}
    ]);
    assert_eq!(
        build_user_message_blocks("", Some(&segments)),
        vec![
            json!({"kind":"file","path":path,"mimeType":"image/png","source":"attachment"}),
            json!({"kind":"text","text":"Compare with "}),
            json!({"kind":"file","path":"reference.png","source":"mention"}),
        ]
    );
}

#[test]
fn crossagent_grant_is_revoked_when_leaving_wsl_execution() {
    use std::sync::atomic::Ordering;

    let h = Harness::new(Vec::new());
    let native = Arc::new(super::super::NativeSupervisor::new_direct(
        h._dir.path().to_path_buf(),
        Arc::clone(&h.db),
        Arc::clone(&h.events),
        Arc::clone(&h.scrollback),
        Arc::clone(&h.registry),
    ));
    let server = Arc::new(
        AppControlsMcpServer::new(
            "fixture".into(),
            "test".into(),
            Arc::clone(&h.db),
            Arc::clone(&h.events),
            Arc::new(crate::settings_authority::SettingsAuthority::open(h._dir.path()).unwrap()),
            None,
        )
        .with_native_supervisor(Arc::clone(&native)),
    );
    h.service
        .dispatch("startThread", &gui_start_payload("t", "codex", "hello"))
        .expect("start mock session");
    let wsl = json!({"crossagentMcp":true,"executionEnvironment":{"kind":"wsl","distro":"Ubuntu"}});
    let project_only = json!({"crossagentMcp":true});
    for (prior, next, revoked) in [
        (&wsl, &wsl, false),
        (&wsl, &json!({"crossagentMcp":true}), true),
        (
            &wsl,
            &json!({"crossagentMcp":true,"executionEnvironment":{"kind":"windows"}}),
            true,
        ),
        (
            &wsl,
            &json!({"crossagentMcp":true,"executionEnvironment":{"kind":"wsl","distro":"Debian"}}),
            true,
        ),
        (&project_only, &project_only, false),
    ] {
        let grant = server.crossagent_session_access("t", &[]).expect("grant");
        let revocation = grant.revocation();
        let controls = server.session_access("t", None, &[]).expect("controls");
        let mut state = lock_unpoisoned(&h.service.inner.state);
        let session = state.sessions.get_mut("t").expect("session");
        session.wsl_launch = true;
        session.wsl_distro = Some("Ubuntu".into());
        session.config = prior.clone();
        session.crossagent_access = Some(grant);
        session.app_controls_access = Some(controls);
        session.update_config(next);
        assert_eq!(session.app_controls_access.is_none(), revoked);
        assert_eq!(session.crossagent_access.is_none(), revoked);
        assert_eq!(revocation.load(Ordering::SeqCst), revoked);
        session.crossagent_access = None;
    }
    server.stop();
}

#[test]
fn app_controls_grants_are_scoped_to_their_session_lifetime() {
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpStream;

    let h = Harness::new(Vec::new());
    let server = Arc::new(AppControlsMcpServer::new(
        "global-test-token".into(),
        "test".into(),
        Arc::clone(&h.db),
        Arc::clone(&h.events),
        Arc::new(crate::settings_authority::SettingsAuthority::open(h._dir.path()).unwrap()),
        None,
    ));
    h.service.set_app_controls(Arc::clone(&server));
    assert!(server.listen_addr().is_none());
    for id in ["first", "second"] {
        h.service
            .dispatch("startThread", &gui_start_payload(id, "codex", "hello"))
            .expect("start mock session");
    }
    let configs = h.backend.opened_configs();
    let grant = |index: usize| {
        configs[index]
            .mcp_servers
            .iter()
            .find_map(|server| match server {
                McpServer::Http { name, url, headers } if name == "poracode" => {
                    Some((url.clone(), headers[0].value.clone()))
                }
                _ => None,
            })
            .expect("scoped app-controls grant")
    };
    let first = grant(0);
    let second = grant(1);
    assert_ne!(first.1, second.1);
    let ping = |grant: &(String, String)| {
        let addr = server.listen_addr().expect("loopback listener");
        assert!(grant.0.starts_with(&format!("http://{addr}/mcp")));
        assert!(addr.ip().is_loopback());
        let mut socket = TcpStream::connect(addr).expect("connect");
        socket
            .set_read_timeout(Some(std::time::Duration::from_secs(5)))
            .unwrap();
        let body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        write!(socket, "POST /mcp HTTP/1.1\r\nHost: {addr}\r\nAuthorization: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", grant.1, body.len()).expect("request");
        let mut status = String::new();
        BufReader::new(socket)
            .read_line(&mut status)
            .expect("HTTP status");
        status.trim_end().to_owned()
    };
    assert_eq!(ping(&first), "HTTP/1.1 200 OK");
    assert_eq!(ping(&second), "HTTP/1.1 200 OK");
    h.service
        .dispatch("closeThread", &json!({"threadId":"first"}))
        .expect("close first");
    assert_eq!(ping(&first), "HTTP/1.1 401 Unauthorized");
    assert_eq!(ping(&second), "HTTP/1.1 200 OK");
    h.service
        .dispatch("closeThread", &json!({"threadId":"second"}))
        .expect("close second");
    assert_eq!(ping(&second), "HTTP/1.1 401 Unauthorized");
    server.stop();
}

#[test]
fn nothing_starts_in_a_thread_or_project_being_removed() {
    let h = Harness::new(vec![]);
    h.db.upsert_project(
        &json!({"id":"p", "name":"Project", "location":{"kind":"posix","path":"/tmp"}, "createdAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("project");
    h.db.upsert_thread(
        &json!({"id":"stored", "projectId":"p", "title":"Thread", "agentKind":"codex", "config":{}, "status":"idle", "attention":"none", "createdAt":"2026-01-01T00:00:00.000Z", "updatedAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("thread");
    let start = |thread: &str| {
        h.service
            .dispatch("startThread", &gui_start_payload(thread, "codex", "hello"))
    };
    let removing = h.db.removals().remove_threads(&["t".to_owned()]);
    assert!(start("t").unwrap_err().contains("being removed"));
    drop(removing);
    let removing = h.db.removals().remove_project("p");
    assert!(start("stored").unwrap_err().contains("being removed"));
    let mut fresh = gui_start_payload("new", "codex", "hello");
    fresh["projectId"] = json!("p");
    assert!(h.service.dispatch("startThread", &fresh).is_err());
    assert!(h.backend.opened_configs().is_empty());
    drop(removing);
    start("stored").expect("start once the removal ended");
}

#[test]
fn claude_profile_reaches_only_its_own_sidecar_session() {
    let h = Harness::new(vec![]);
    let home = h._dir.path().join("claude account");
    std::fs::write(h._dir.path().join("settings.json"),json!({"agentInstances":{
      "work":{"driver":"claude","config":{"configDir":home},"environment":{"PROFILE_KEY":{"value":"fixture"}}}
    }}).to_string()).unwrap();
    let mut payload = gui_start_payload("profile", "claude:work", "hello");
    payload["env"] = json!({"CLAUDE_CONFIG_DIR":"wrong","UNRELATED":"ignored"});
    h.service
        .dispatch("startThread", &payload)
        .expect("start profile");
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("other", "claude", "hello"),
        )
        .expect("start base");
    let opened = h.backend.opened_configs();
    let env = opened[0].sidecar_profile_env.as_ref().unwrap();
    assert_eq!(env["CLAUDE_CONFIG_DIR"], home.to_string_lossy());
    assert_eq!(env["PROFILE_KEY"], "fixture");
    assert_eq!(env.len(), 2);
    assert!(opened[1].sidecar_profile_env.is_none());
}

#[test]
fn chat_sessions_get_their_own_agent_settings_for_this_machine() {
    let h = Harness::new(vec![]);
    let root = h._dir.path();
    std::fs::write(
        root.join("settings.json"),
        json!({
            "agentInstances":{"work":{"driver":"claude","config":{"configDir":root.join("account")}}},
            "agentSettings":{
                "claude":{"chromeIntegration":false,"scrollSpeed":"3"},
                "claude:work":{"noFlicker":false},
                "cursor":{"sdkApiKey":"saved-key"},
            },
            "machineSettings":{"local":{"agentSettings":{"claude":{"scrollSpeed":"9"}}}},
        })
        .to_string(),
    )
    .expect("settings");
    let settings = crate::settings_authority::SettingsAuthority::open(root).expect("settings");
    let service = ThreadSessionService::with_backend_and_settings(
        root.to_path_buf(),
        Arc::clone(&h.db),
        Some(Arc::new(settings)),
        Arc::clone(&h.events),
        Arc::clone(&h.scrollback),
        Arc::clone(&h.registry),
        Arc::new(HookCoordinator::new()),
        Arc::clone(&h.backend) as Arc<dyn ProviderBackend>,
    );
    for (thread, kind) in [
        ("base", "claude"),
        ("profile", "claude:work"),
        ("sdk", "cursor"),
    ] {
        service
            .dispatch("startThread", &gui_start_payload(thread, kind, "hello"))
            .expect("start");
    }
    let opened = h.backend.opened_configs();
    let settings = |index: usize| opened[index].extra["agentSettings"].clone();
    assert_eq!(
        settings(0),
        json!({"chromeIntegration":false,"scrollSpeed":"9"})
    );
    assert_eq!(settings(1), json!({"noFlicker":false}));
    assert_eq!(settings(2), json!({}));
}

#[test]
fn a_running_session_reads_training_consent_from_the_current_settings() {
    let h = Harness::new(vec![]);
    let consent = |allowed: bool| {
        h.db.update_shared_settings(
            &json!({"agentSettings":{"muse":{"allowModelTraining":allowed}}}),
            None,
            &h.events,
        )
        .expect("settings");
    };
    consent(true);
    h.service
        .dispatch("startThread", &gui_start_payload("thread", "muse", "hello"))
        .expect("start");
    let config = h.backend.opened_configs().remove(0);
    let live = config.live_agent_settings.expect("live settings");
    assert_eq!(live()["allowModelTraining"], true);
    consent(false);
    assert_eq!(live()["allowModelTraining"], false);
    assert_eq!(config.extra["agentSettings"]["allowModelTraining"], true);
}

#[test]
fn a_sessions_slash_commands_reach_the_thread_state() {
    let h = Harness::new(vec![]);
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("thread", "claude", "hello"),
        )
        .expect("start");
    let handle = Arc::clone(&lock_unpoisoned(&h.backend.opened)[0].1);
    let commands = json!([{"id":"ship","label":"ship"}]);
    let published = || {
        h.drain_events()
            .into_iter()
            .filter(|event| event["type"] == "thread-state" && event["threadId"] == "thread")
            .collect::<Vec<_>>()
    };
    h.drain_events();

    handle.sink.on_slash_commands(commands.clone());
    let states = published();
    assert_eq!(states.len(), 1, "{states:?}");
    assert_eq!(states[0]["slashCommands"], commands);

    handle.sink.on_slash_commands(commands);
    assert!(published().is_empty());
}

#[test]
fn saved_secrets_are_opened_before_launch_and_never_passed_on_sealed() {
    let h = Harness::new(vec![]);
    let root = h._dir.path();
    let seal = |value: &str| h.service.inner.secrets.seal(value).expect("seal");
    let write = |settings: Value| {
        std::fs::write(root.join("settings.json"), settings.to_string()).expect("settings");
    };
    let profile = |value: String| {
        json!({"agentInstances":{"work":{"driver":"claude","config":{"configDir":root.join("account")},
            "environment":{"ANTHROPIC_API_KEY":{"value":value,"sensitive":true}}}}})
    };
    write(profile(seal("profile-key")));
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("profile", "claude:work", "hello"),
        )
        .expect("start profile");
    write(json!({"agentSettings":{"grok":{"sdkApiKey":seal("saved-key")}}}));
    let settings = crate::settings_authority::SettingsAuthority::open(root).expect("settings");
    ThreadSessionService::with_backend_and_settings(
        root.to_path_buf(),
        Arc::clone(&h.db),
        Some(Arc::new(settings)),
        Arc::clone(&h.events),
        Arc::clone(&h.scrollback),
        Arc::clone(&h.registry),
        Arc::new(HookCoordinator::new()),
        Arc::clone(&h.backend) as Arc<dyn ProviderBackend>,
    )
    .dispatch("startThread", &gui_start_payload("sdk", "cursor", "hello"))
    .expect("start with the saved key");
    let opened = h.backend.opened_configs();
    let env = |index: usize| {
        opened[index]
            .sidecar_profile_env
            .clone()
            .expect("environment")
    };
    assert_eq!(env(0)["ANTHROPIC_API_KEY"], "profile-key");
    assert_eq!(
        env(1),
        BTreeMap::from([("CURSOR_API_KEY".to_owned(), "saved-key".to_owned())])
    );

    // Falling back to another account would be worse than not starting.
    write(profile("lc-safe:v1:AAAA:AAAA:AAAA".to_owned()));
    let error = h
        .service
        .dispatch(
            "startThread",
            &gui_start_payload("broken", "claude:work", "hello"),
        )
        .expect_err("unreadable key");
    assert!(error.contains("ANTHROPIC_API_KEY") && !error.contains("lc-safe"));
    assert_eq!(h.backend.opened_configs().len(), 2);
}

#[test]
fn an_sdk_profile_environment_wins_over_the_saved_key() {
    let h = Harness::new(vec![]);
    let root = h._dir.path();
    std::fs::write(
        root.join("settings.json"),
        json!({
            "agentInstances":{"work":{"driver":"cursor",
                "environment":{"CURSOR_API_KEY":{"value":"profile-key"}}}},
            "agentSettings":{"cursor":{"sdkApiKey":"saved-key"}},
        })
        .to_string(),
    )
    .expect("settings");
    let settings = crate::settings_authority::SettingsAuthority::open(root).expect("settings");
    let service = ThreadSessionService::with_backend_and_settings(
        root.to_path_buf(),
        Arc::clone(&h.db),
        Some(Arc::new(settings)),
        Arc::clone(&h.events),
        Arc::clone(&h.scrollback),
        Arc::clone(&h.registry),
        Arc::new(HookCoordinator::new()),
        Arc::clone(&h.backend) as Arc<dyn ProviderBackend>,
    );
    for (thread, kind) in [("profile", "cursor:work"), ("base", "cursor")] {
        service
            .dispatch("startThread", &gui_start_payload(thread, kind, "hello"))
            .expect("start");
    }
    let opened = h.backend.opened_configs();
    let key = |index: usize| {
        opened[index].sidecar_profile_env.as_ref().expect("env")["CURSOR_API_KEY"].clone()
    };
    assert_eq!((key(0), key(1)), ("profile-key".into(), "saved-key".into()));
}

#[test]
fn a_wsl_sdk_session_gets_the_saved_key_in_its_settings() {
    let h = Harness::new(vec![]);
    let plan = poracode_supervisor::ProviderRuntimeDispatcher::from_manifests(Vec::new())
        .expect("dispatcher")
        .resolve("cursor")
        .expect("plan");
    let plan = RuntimeLaunchPlan {
        lane: RuntimeLane::NodeSidecar,
        ..plan
    };
    let settings = json!({"agentSettings":{"cursor":{"sdkApiKey":"saved-key"}}});
    let location = json!({"kind":"wsl","distro":"Ubuntu","linuxPath":"/home/u/project"});
    let env = h
        .service
        .sdk_sign_in(
            &plan,
            None,
            &settings,
            &location,
            &json!({}),
            "/home/u/project",
        )
        .expect("sign-in")
        .expect("the saved key");
    assert_eq!(
        env,
        BTreeMap::from([("CURSOR_API_KEY".to_owned(), "saved-key".to_owned())])
    );

    let account = crate::native_supervisor::providers::sidecar_account("cursor").expect("account");
    assert_eq!(
        account.key_as_settings(&env, Some(&json!({"mark":"kept"}))),
        Some(json!({"mark":"kept","sdkApiKey":"saved-key"}))
    );
    let mut profile = env.clone();
    profile.insert("OTHER".to_owned(), "1".to_owned());
    assert_eq!(account.key_as_settings(&profile, None), None);
}

#[test]
fn a_session_on_an_sdk_runtime_opens_in_the_sidecar_with_its_own_key() {
    let h = Harness::new(vec![]);
    let root = h._dir.path();
    std::fs::write(
        root.join("settings.json"),
        json!({
            "agentInstances":{
                "work":{"driver":"grok","environment":{"CURSOR_API_KEY":{"value":"profile-key"}}},
                "keyless":{"driver":"grok"},
            },
            "agentSettings":{"grok":{"sdkApiKey":"saved-key"}},
        })
        .to_string(),
    )
    .expect("settings");
    let settings = crate::settings_authority::SettingsAuthority::open(root).expect("settings");
    let service = ThreadSessionService::with_backend_and_settings(
        root.to_path_buf(),
        Arc::clone(&h.db),
        Some(Arc::new(settings)),
        Arc::clone(&h.events),
        Arc::clone(&h.scrollback),
        Arc::clone(&h.registry),
        Arc::new(HookCoordinator::new()),
        Arc::clone(&h.backend) as Arc<dyn ProviderBackend>,
    );
    let start = |thread: &str, kind: &str, variant: Option<&str>, session: Option<&str>| {
        let mut payload = gui_start_payload(thread, kind, "hello");
        if let Some(variant) = variant {
            payload["config"]["runtimeVariant"] = json!(variant);
        }
        if let Some(session) = session {
            payload["sessionRef"] =
                json!({"providerSessionId":session,"discoveredAt":"2026-01-01T00:00:00.000Z"});
        }
        service.dispatch("startThread", &payload)
    };
    start("selected", "grok", Some("sdk"), None).expect("selected");
    // A saved session stays on the runtime that made it.
    start("saved", "grok", Some("acp"), Some("sdk:one")).expect("saved sdk");
    start("older", "grok", Some("sdk"), Some("acp-session")).expect("saved acp");
    start("profile", "grok:work", Some("sdk"), None).expect("profile");
    let error = start("keyless", "grok:keyless", Some("sdk"), None).expect_err("no key");
    // Clients translate this refusal by its wording.
    assert_eq!(
        error.to_string(),
        "The selected SDK profile requires CURSOR_API_KEY."
    );

    let opened = h.backend.opened_configs();
    let lanes: Vec<_> = opened
        .iter()
        .map(|config| {
            (
                config.launch_plan.as_ref().expect("plan").lane,
                config
                    .sidecar_profile_env
                    .as_ref()
                    .map(|env| env["CURSOR_API_KEY"].as_str()),
            )
        })
        .collect();
    assert_eq!(
        lanes,
        [
            (RuntimeLane::NodeSidecar, Some("saved-key")),
            (RuntimeLane::NodeSidecar, Some("saved-key")),
            (RuntimeLane::GrokAcp, None),
            (RuntimeLane::NodeSidecar, Some("profile-key")),
        ]
    );
}

#[test]
fn grok_routes_saved_sessions_by_id_and_new_sessions_by_variant() {
    let h = Harness::new(vec![]);
    std::fs::write(h._dir.path().join("settings.json"), json!({"agentInstances":{
        "work":{"driver":"grok","environment":{"GROK_BUILD_API_KEY":{"value":"work-key"},"OTHER":{"value":"private"}}},
        "empty":{"driver":"cursor"},
        "foreign":{"driver":"claude","environment":{"CURSOR_API_KEY":{"value":"wrong"}}}
    }}).to_string()).unwrap();
    for (thread, variant, resume, expected) in [
        ("new", "sdk", None, RuntimeLane::NodeSidecar),
        ("resume", "acp", Some("sdk:saved"), RuntimeLane::NodeSidecar),
        ("cli", "sdk", Some("native"), RuntimeLane::GrokAcp),
        ("default", "acp", None, RuntimeLane::GrokAcp),
    ] {
        let mut payload = gui_start_payload(thread, "grok", "hello");
        payload["config"]["runtimeVariant"] = json!(variant);
        if let Some(id) = resume {
            payload["sessionRef"] = json!({"providerSessionId":id});
        }
        h.service.dispatch("startThread", &payload).unwrap();
        let configs = h.backend.opened_configs();
        let plan = configs.last().unwrap().launch_plan.clone().unwrap();
        assert_eq!(plan.lane, expected, "{thread}");
    }
    for id in ["work", "empty", "foreign", "missing"] {
        let mut payload = gui_start_payload(id, "grok", "hello");
        payload["agentInstanceId"] = json!(id);
        payload["config"]["runtimeVariant"] = json!("sdk");
        let result = h.service.dispatch("startThread", &payload);
        if id != "work" {
            result.expect_err("cannot use a different account");
            continue;
        }
        result.unwrap();
        let configs = h.backend.opened_configs();
        let cfg = configs.last().unwrap();
        assert_eq!(
            cfg.launch_plan.as_ref().unwrap().instance_id.as_deref(),
            Some("work")
        );
        assert_eq!(
            cfg.sidecar_profile_env.as_ref().unwrap(),
            &BTreeMap::from([("CURSOR_API_KEY".into(), "work-key".into())])
        );
    }
    let mut payload = gui_start_payload("wsl", "grok", "hello");
    payload["agentInstanceId"] = json!("work");
    payload["config"]["runtimeVariant"] = json!("sdk");
    // Refused before the profile's home is created, so the distribution is never
    // reached. A real name here would leave a folder in the developer's own.
    payload["projectLocation"] =
        json!({"kind":"wsl","distro":"PoracodeMissing","linuxPath":"/work"});
    payload["cwd"] = json!("/work");
    let error = h
        .service
        .dispatch("startThread", &payload)
        .expect_err("no host key in WSL");
    assert!(error.to_string().contains("host SDK profile"), "{error}");
    assert_eq!(h.backend.opened_configs().len(), 5);
}

#[test]
fn managed_profile_home_matches_node_owned_data_root() {
    #[cfg(windows)]
    let (root, namespace) = (r"C:\qa\profile.host-v1", "60834af856e283c1");
    #[cfg(not(windows))]
    let (root, namespace) = ("/tmp/profile.host-v1", "1e9a325c6ee469c6");
    assert_eq!(
        codex_profile_home(std::path::Path::new(root), "work:test/Ξ", true, None).unwrap(),
        format!("~/.poracode/codex-profiles/{namespace}/work%3Atest%2F%CE%9E")
    );
}

#[test]
fn codex_profile_launch_isolates_the_selected_account() {
    let h = Harness::new(vec![]);
    let home = h._dir.path().join("selected account");
    std::fs::write(
        h._dir.path().join("settings.json"),
        json!({"agentInstances":{
            "work":{"driver":"codex","config":{"homeDir":home}}
        }})
        .to_string(),
    )
    .unwrap();
    let mut payload = gui_start_payload("profile", "codex:work", "hello");
    payload["env"] =
        json!({"CODEX_HOME":"wrong","openai_api_key":"fixture","CODEX_ACCESS_TOKEN":"fixture"});
    payload["extra"] = json!({"codexLocalProfile":{"model":"wrong"}});
    h.service
        .dispatch("startThread", &payload)
        .expect("start profile");
    let opened = h.backend.opened_configs();
    assert_eq!(opened.len(), 1);
    assert_eq!(opened[0].env["CODEX_HOME"], home.to_string_lossy());
    assert!(opened[0].extra["codexLocalProfile"].is_null());
    assert!(!opened[0].env.contains_key("openai_api_key"));
    for key in ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"] {
        assert_eq!(opened[0].env[key], "");
    }
    let mut missing = gui_start_payload("profile", "codex:missing", "hello");
    for mode in ["gui", "terminal"] {
        missing["presentationMode"] = json!(mode);
        assert!(
            h.service
                .dispatch("startThread", &missing)
                .unwrap_err()
                .contains("profile is unavailable")
        );
    }
    assert_eq!(h.backend.opened_configs().len(), 1);
    assert!(h.registry.get("profile").is_some());
}

#[test]
fn codex_missing_profiles_never_fall_back_to_the_default_account() {
    let h = Harness::new(vec![]);
    std::fs::write(
        h._dir.path().join("settings.json"),
        r#"{"agentInstances":{"old":{"driver":"codex","config":{"homeDir":"/old"}}}}"#,
    )
    .unwrap();
    for settings in [
        json!({"agentInstances":{}}),
        json!({"agentInstances":{"old":{"driver":"claude"}}}),
    ] {
        assert!(
            h.service
                .resolve_agent_instance_launch("codex", "old", &settings, None)
                .is_err()
        );
    }
    assert!(
        codex_local_profile_args(
            &json!({"model":"alias","endpoint":"http://localhost/v1?token=fixture"})
        )
        .is_err()
    );
}

#[test]
fn a_per_environment_agent_launches_the_command_installed_in_the_distribution() {
    let h = Harness::new(vec![]);
    let settings = json!({"agentInstances":{"registry":{"driver":"acp-generic", "config":{
        "binary":r"C:\agents\agent.exe",
        "args":["--host"],
        "environmentCommands":{"wsl":{"Ubuntu":{
            "binary":"/home/me/.poracode/agents/agent",
            "args":["acp"],
            "env":{"AGENT_HOME":"/home/me/.agent"}
        }}}
    }}}});
    let launch = |distro| {
        h.service
            .resolve_agent_instance_launch("acp-generic", "registry", &settings, distro)
            .map(|launch| launch.expect("instance"))
    };
    let native = launch(None).expect("native");
    assert_eq!(native.binary.as_deref(), Some(r"C:\agents\agent.exe"));
    assert_eq!(native.args, ["--host"]);
    assert!(!native.env.contains_key("AGENT_HOME"));
    let wsl = launch(Some("Ubuntu")).expect("installed distribution");
    assert_eq!(
        wsl.binary.as_deref(),
        Some("/home/me/.poracode/agents/agent")
    );
    assert_eq!(wsl.args, ["acp"]);
    assert_eq!(wsl.env["AGENT_HOME"], "/home/me/.agent");
    assert_eq!(
        launch(Some("Debian")).err().expect("not installed there"),
        "Agent 'registry' is not installed in WSL distribution Debian."
    );
}

#[test]
fn codex_wsl_local_profile_uses_distro_home_and_scoped_credentials() {
    let home = codex_wsl_profile_path("~/.poracode/codex-profiles/work", Some("/home/fixture"))
        .expect("distro home");
    assert_eq!(home, "/home/fixture/.poracode/codex-profiles/work");
    let route = json!({"endpoint":"http://127.0.0.1:11434/v1", "model":"fixture"});
    let profile = codex_profile_launch(Some(&route), home.clone()).expect("local profile");
    assert_eq!(profile.model.as_deref(), Some("fixture"));
    assert!(
        profile
            .args
            .contains(&"model_provider=\"poracode_local\"".to_owned())
    );
    for key in [
        "OPENAI_API_KEY",
        "CODEX_API_KEY",
        "CODEX_ACCESS_TOKEN",
        "CODEX_OAUTH_TOKEN",
    ] {
        assert_eq!(profile.env.get(key).map(String::as_str), Some(""));
    }
    let carried = super::super::providers::codex_wsl_env(&profile.env).expect("WSL environment");
    assert_eq!(carried.get("CODEX_HOME"), Some(&home));
    for key in [
        "OPENAI_API_KEY",
        "CODEX_API_KEY",
        "CODEX_ACCESS_TOKEN",
        "CODEX_OAUTH_TOKEN",
    ] {
        assert_eq!(carried.get(key).map(String::as_str), Some(""));
    }
    assert!(codex_wsl_profile_path("~/.codex", None).is_err());
    for path in [
        "C:\\profile",
        "relative",
        "/mnt/c/profile",
        "/home/../profile",
        "/home/user\nprofile",
        "~/.codex",
    ] {
        assert!(codex_wsl_profile_path(path, None).is_err());
    }
    assert!(codex_wsl_profile_path("~/.codex", Some("/mnt/c/user")).is_err());
    assert!(codex_wsl_profile_path("~/.codex", Some("/home/../other")).is_err());
}

#[test]
fn codex_profile_routes_and_overrides_are_isolated() {
    let directory = tempfile::tempdir().expect("profile fixture");
    let home = directory.path().join("account");
    let resolved = resolve_profile_home(home.to_str().expect("path"), None).expect("home");
    assert_eq!(PathBuf::from(resolved), home);
    assert!(home.is_dir());
    assert!(resolve_profile_home("relative", None).is_err());
    assert!(
        validate_codex_wsl_overrides(&BTreeMap::from([(
            "OPENAI_API_KEY".into(),
            "fixture".into()
        )]))
        .is_err()
    );
    assert!(
        validate_codex_wsl_overrides(&BTreeMap::from([("TERM".into(), "xterm".into())])).is_ok()
    );
    let (args, model) = codex_local_profile_args(&json!({
        "endpoint": "http://127.0.0.1:11434/v1", "model": "fixture",
        "baseModel": "base", "contextLength": 10000
    }))
    .expect("local route");
    assert_eq!(model.as_deref(), Some("fixture"));
    assert!(args.contains(&"model_provider=\"poracode_local\"".to_owned()));
    assert!(args.contains(&"model_auto_compact_token_limit=9500".to_owned()));
    assert!(
        codex_local_profile_args(&json!({
            "endpoint": "https://user:password@example.com", "model": "fixture"
        }))
        .is_err()
    );
}
use std::sync::mpsc::Receiver;
use std::time::{Duration, Instant};

use poracode_supervisor::AcpProviderManifest;
#[cfg(unix)]
use poracode_supervisor::{AGENT_EVENT_PROTOCOL_VERSION, MIN_AGENT_EVENT_PROTOCOL_VERSION};
use tempfile::TempDir;

use super::super::execd_client::ExecdClientConfig;
use crate::events::BusMessage;

#[cfg(windows)]
mod executable_choice;
mod inherited_history;
mod launch_failures;
mod launch_states;
mod one_shot_launch;
mod opencode_terminal;
mod profile_launch;
mod repositories;
mod sidecar_events;
mod terminal_launch;
mod terminal_status;
mod thread_started;
mod turns;

fn fake_manifest(id: &str) -> AcpProviderManifest {
    AcpProviderManifest {
        id: id.to_owned(),
        display_name: format!("Fake {id}"),
        binary: "sh".to_owned(),
        acp_args: vec![],
        supports_mcp: true,
        supports_steering: false,
        supports_session_resume: true,
        hook_supported: true,
    }
}

#[allow(dead_code)]
#[derive(Clone, Debug)]
enum RecordedCall {
    StartTurn {
        turn_id: String,
        prompt: String,
        config: Option<Value>,
    },
    SteerTurn {
        turn_id: String,
        prompt: String,
    },
    Goal {
        action: String,
        objective: Option<String>,
    },
    Interrupt {
        turn_id: Option<String>,
    },
    RespondServerRequest {
        request_id: String,
        response: Value,
    },
    CreateRevertAnchor {
        num_turns: u64,
    },
    RestoreRevertAnchor {
        anchor: Value,
    },
    Rollback {
        num_turns: u64,
    },
    ReloadMcp {
        servers: Vec<String>,
    },
    InvokeAction {
        action_id: String,
        payload: Value,
    },
    Close,
}

struct MockSessionState {
    lane: RuntimeLane,
    calls: Vec<RecordedCall>,
    supports_native_steer: bool,
    steer_keeps_message: bool,
    needs_relaunch: bool,
    stop_retires_session: bool,
    /// What a Stop's close could not confirm.
    stop_warning: Option<String>,
    reports_settled_status: bool,
    revert_anchor: Option<Value>,
    actions: Vec<Value>,
    voice_answer_sdp: Option<String>,
    fail_start_turn: Option<String>,
    fail_steer: Option<String>,
    fail_close: bool,
    close_delay: Option<Duration>,
    open_row: bool,
    takes_turn_context: bool,
    /// Text handed to the running turn.
    turn_context: Vec<String>,
}

impl Default for MockSessionState {
    fn default() -> Self {
        Self {
            calls: Vec::new(),
            lane: RuntimeLane::CodexJsonRpc,
            supports_native_steer: false,
            steer_keeps_message: false,
            needs_relaunch: false,
            stop_retires_session: false,
            stop_warning: None,
            reports_settled_status: false,
            revert_anchor: Some(json!({ "turn": 2 })),
            actions: vec![
                json!({ "id": "summarize" }),
                json!({ "id": "control_goal" }),
            ],
            voice_answer_sdp: Some("v=0\r\ns=mock-answer\r\n".to_owned()),
            fail_start_turn: None,
            fail_steer: None,
            fail_close: false,
            close_delay: None,
            open_row: false,
            takes_turn_context: false,
            turn_context: Vec::new(),
        }
    }
}

struct MockProviderHandle {
    sink: Arc<dyn ProviderEventSink>,
    state: Mutex<MockSessionState>,
}

impl MockProviderHandle {
    fn new(sink: Arc<dyn ProviderEventSink>, initial: MockSessionState) -> Self {
        Self {
            sink,
            state: Mutex::new(initial),
        }
    }

    fn calls(&self) -> Vec<RecordedCall> {
        lock_unpoisoned(&self.state).calls.clone()
    }
}

impl ProviderSessionHandle for MockProviderHandle {
    fn provider_id(&self) -> &str {
        match self.lane() {
            RuntimeLane::ClaudeStreamJson | RuntimeLane::NodeSidecar => "claude",
            RuntimeLane::OpenCodeHttpSse => "opencode",
            _ => "codex",
        }
    }

    fn thread_id(&self) -> &str {
        "mock-thread"
    }

    fn session_id(&self) -> Option<String> {
        Some("mock-session".to_owned())
    }

    fn lane(&self) -> RuntimeLane {
        lock_unpoisoned(&self.state).lane
    }

    fn send_prompt(&self, turn_id: &str, prompt: &str) -> Result<(), String> {
        self.start_turn(turn_id, prompt, None)
    }

    fn cancel(&self) -> Result<(), String> {
        self.interrupt(None)
    }

    fn start_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
    ) -> Result<(), String> {
        let mut st = lock_unpoisoned(&self.state);
        st.calls.push(RecordedCall::StartTurn {
            turn_id: turn_id.to_owned(),
            prompt: prompt.to_owned(),
            config: config.cloned(),
        });
        if let Some(err) = st.fail_start_turn.clone() {
            return Err(err);
        }
        Ok(())
    }

    fn supports_native_steer(&self) -> bool {
        lock_unpoisoned(&self.state).supports_native_steer
    }

    /// Like a provider that answers one command itself, without a turn's text.
    fn accepts_turn_context(&self, _turn_id: &str, prompt: &str) -> bool {
        !prompt.starts_with("/own-command")
    }

    fn takes_turn_context(&self) -> bool {
        lock_unpoisoned(&self.state).takes_turn_context
    }

    fn add_turn_context(&self, text: &str) -> Result<(), String> {
        lock_unpoisoned(&self.state)
            .turn_context
            .push(text.to_owned());
        Ok(())
    }

    fn steer_keeps_message(&self) -> bool {
        lock_unpoisoned(&self.state).steer_keeps_message
    }

    fn needs_relaunch(&self, _config: &Value) -> bool {
        lock_unpoisoned(&self.state).needs_relaunch
    }

    fn reports_settled_status(&self) -> bool {
        lock_unpoisoned(&self.state).reports_settled_status
    }

    fn stop_retires_session(&self) -> bool {
        lock_unpoisoned(&self.state).stop_retires_session
    }

    fn close_stopped(&self, unconfirmed: Box<dyn FnOnce(String) + Send>) -> Result<(), String> {
        let warning = lock_unpoisoned(&self.state).stop_warning.clone();
        if let Some(warning) = warning {
            unconfirmed(warning);
        }
        self.close()
    }

    fn settle_open_rows(&self) {
        if lock_unpoisoned(&self.state).open_row {
            self.sink.on_runtime_event(json!({
                "type": "item.completed", "itemId": "open-row",
                "payload": {"name": "Agent", "status": "error"},
            }));
        }
    }

    fn steer_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        _config: Option<&Value>,
    ) -> Result<(), String> {
        let rejected = {
            let mut st = lock_unpoisoned(&self.state);
            st.calls.push(RecordedCall::SteerTurn {
                turn_id: turn_id.to_owned(),
                prompt: prompt.to_owned(),
            });
            st.fail_steer.clone()
        };
        if let Some(error) = rejected {
            return Err(error);
        }
        // A provider streams the reply before it acknowledges the steer.
        self.sink.on_runtime_event(json!({
            "type": "item.started", "itemId": format!("reply-{prompt}"),
            "itemType": "assistant_message",
        }));
        Ok(())
    }

    fn interrupt(&self, turn_id: Option<&str>) -> Result<(), String> {
        lock_unpoisoned(&self.state)
            .calls
            .push(RecordedCall::Interrupt {
                turn_id: turn_id.map(str::to_owned),
            });
        Ok(())
    }

    fn respond_server_request(&self, request_id: &str, response: Value) -> Result<(), String> {
        lock_unpoisoned(&self.state)
            .calls
            .push(RecordedCall::RespondServerRequest {
                request_id: request_id.to_owned(),
                response,
            });
        Ok(())
    }

    fn create_revert_anchor(&self, num_turns: u64) -> Result<Option<Value>, String> {
        let mut st = lock_unpoisoned(&self.state);
        st.calls
            .push(RecordedCall::CreateRevertAnchor { num_turns });
        Ok(st.revert_anchor.clone())
    }

    fn restore_revert_anchor(&self, anchor: &Value) -> Result<(), String> {
        lock_unpoisoned(&self.state)
            .calls
            .push(RecordedCall::RestoreRevertAnchor {
                anchor: anchor.clone(),
            });
        Ok(())
    }

    fn rollback(&self, num_turns: u64) -> Result<(), String> {
        lock_unpoisoned(&self.state)
            .calls
            .push(RecordedCall::Rollback { num_turns });
        Ok(())
    }

    fn start_mcp_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: &Value,
        servers: &[super::super::user_mcp::UserMcpServer],
        builtins: &[McpServer],
        _segments: Option<&Value>,
    ) -> Result<(), String> {
        lock_unpoisoned(&self.state)
            .calls
            .push(RecordedCall::ReloadMcp {
                servers: servers
                    .iter()
                    .map(|s| s.id.clone())
                    .chain(builtins.iter().filter_map(|s| match s {
                        McpServer::Http { name, .. } => Some(name.clone()),
                        _ => None,
                    }))
                    .collect(),
            });
        self.start_turn(turn_id, prompt, Some(config))
    }

    fn session_actions(&self) -> Vec<Value> {
        lock_unpoisoned(&self.state).actions.clone()
    }

    fn control_goal(&self, action: &str, objective: Option<&str>) -> Option<Result<(), String>> {
        lock_unpoisoned(&self.state).calls.push(RecordedCall::Goal {
            action: action.to_owned(),
            objective: objective.map(str::to_owned),
        });
        Some(Ok(()))
    }

    fn invoke_session_action(&self, action_id: &str, payload: &Value) -> Result<Value, String> {
        let mut st = lock_unpoisoned(&self.state);
        st.calls.push(RecordedCall::InvokeAction {
            action_id: action_id.to_owned(),
            payload: payload.clone(),
        });
        if action_id == "connect_voice" {
            let sdp = st
                .voice_answer_sdp
                .clone()
                .ok_or_else(|| "Voice unavailable.".to_owned())?;
            return Ok(json!({ "answerSdp": sdp }));
        }
        Ok(json!({ "ok": true, "actionId": action_id }))
    }

    fn close(&self) -> Result<(), String> {
        let (delay, fail) = {
            let mut st = lock_unpoisoned(&self.state);
            st.calls.push(RecordedCall::Close);
            (st.close_delay, st.fail_close)
        };
        if let Some(delay) = delay {
            std::thread::sleep(delay);
        }
        if fail {
            Err("close failed".to_owned())
        } else {
            Ok(())
        }
    }
}

struct MockBackend {
    execd: Arc<ExecdClient>,
    dispatcher: Arc<ProviderRuntimeDispatcher>,
    next_state: Mutex<MockSessionState>,
    opened: Mutex<Vec<(ProviderSessionConfig, Arc<MockProviderHandle>)>>,
    open_error: Mutex<Option<String>>,
    on_open: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl MockBackend {
    fn new(dir: &TempDir, manifests: Vec<AcpProviderManifest>) -> Self {
        let execd = Arc::new(
            ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
                .expect("direct execd"),
        );
        let dispatcher =
            Arc::new(ProviderRuntimeDispatcher::from_manifests(manifests).expect("dispatcher"));
        Self {
            execd,
            dispatcher,
            next_state: Mutex::new(MockSessionState::default()),
            opened: Mutex::new(Vec::new()),
            open_error: Mutex::new(None),
            on_open: Mutex::new(None),
        }
    }

    fn latest_handle(&self) -> Arc<MockProviderHandle> {
        lock_unpoisoned(&self.opened)
            .last()
            .expect("at least one opened session")
            .1
            .clone()
    }

    fn handle_at(&self, index: usize) -> Arc<MockProviderHandle> {
        lock_unpoisoned(&self.opened)[index].1.clone()
    }

    fn opened_configs(&self) -> Vec<ProviderSessionConfig> {
        lock_unpoisoned(&self.opened)
            .iter()
            .map(|(cfg, _)| cfg.clone())
            .collect()
    }
}

impl ProviderBackend for MockBackend {
    fn execd(&self) -> &Arc<ExecdClient> {
        &self.execd
    }

    fn dispatcher(&self) -> &Arc<ProviderRuntimeDispatcher> {
        &self.dispatcher
    }

    fn open_session(
        &self,
        config: ProviderSessionConfig,
        sink: Arc<dyn ProviderEventSink>,
    ) -> Result<Arc<dyn ProviderSessionHandle>, String> {
        let on_open = lock_unpoisoned(&self.on_open).take();
        if let Some(on_open) = on_open {
            on_open();
        }
        if let Some(err) = lock_unpoisoned(&self.open_error).clone() {
            return Err(err);
        }
        let template = {
            let st = lock_unpoisoned(&self.next_state);
            MockSessionState {
                calls: Vec::new(),
                lane: st.lane,
                supports_native_steer: st.supports_native_steer,
                steer_keeps_message: st.steer_keeps_message,
                needs_relaunch: st.needs_relaunch,
                stop_retires_session: st.stop_retires_session,
                stop_warning: st.stop_warning.clone(),
                reports_settled_status: st.reports_settled_status,
                revert_anchor: st.revert_anchor.clone(),
                actions: st.actions.clone(),
                voice_answer_sdp: st.voice_answer_sdp.clone(),
                fail_start_turn: st.fail_start_turn.clone(),
                fail_steer: st.fail_steer.clone(),
                fail_close: st.fail_close,
                close_delay: st.close_delay,
                open_row: st.open_row,
                takes_turn_context: st.takes_turn_context,
                turn_context: Vec::new(),
            }
        };
        let handle = Arc::new(MockProviderHandle::new(sink, template));
        lock_unpoisoned(&self.opened).push((config, Arc::clone(&handle)));
        Ok(handle)
    }
}

#[allow(dead_code)]
struct Harness {
    db: Arc<EmbeddedDb>,
    events: Arc<EventBus>,
    scrollback: Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
    registry: Arc<SupervisorSessionRegistry>,
    backend: Arc<MockBackend>,
    service: ThreadSessionService,
    rx: Receiver<BusMessage>,
    // Dropped last: Windows cannot delete a folder with open files in it.
    _dir: TempDir,
}

#[test]
fn close_cannot_confirm_while_start_is_pending() {
    let harness = Harness::new(Vec::new());
    let start = harness
        .service
        .admit_agent_start("pending", "")
        .expect("start");
    let close = || {
        harness
            .service
            .close_thread_confirmed(&json!({"threadId":"pending"}))
            .expect("close")
    };
    assert_eq!(close()["confirmed"], false);
    std::thread::scope(|scope| {
        let service = &harness.service;
        let closing = scope.spawn(move || {
            service.close_thread_confirmed(&json!({"threadId":"pending","waitForStart":true}))
        });
        drop(start);
        assert_eq!(closing.join().unwrap().unwrap()["confirmed"], true);
    });
    assert_eq!(close()["confirmed"], true);
}

#[test]
fn concurrent_agent_admission_respects_limit_and_releases() {
    let harness = Harness::new(Vec::new());
    harness
        .db
        .update_shared_settings(
            &json!({"hostResourceAdmission": {"maxActiveAgentSessions": 1}}),
            None,
            &harness.events,
        )
        .expect("settings");
    std::thread::scope(|scope| {
        let first = harness
            .service
            .admit_agent_start("first", "")
            .expect("first");
        let service = &harness.service;
        scope
            .spawn(move || {
                assert!(service.admit_agent_start("second", "").is_err());
                assert!(service.admit_agent_start("first", "").is_err());
                assert_eq!(service.agent_usage(), (0, 1));
            })
            .join()
            .expect("join");
        drop(first);
        assert!(harness.service.admit_agent_start("second", "").is_ok());
    });
}

#[test]
fn delegated_children_count_toward_the_agent_session_limit() {
    let harness = Harness::new(Vec::new());
    harness
        .db
        .update_shared_settings(
            &json!({"hostResourceAdmission": {"maxActiveAgentSessions": 2}}),
            None,
            &harness.events,
        )
        .expect("settings");
    let thread = harness
        .service
        .admit_agent_start("thread", "")
        .expect("thread");
    let child = harness.service.admit_delegated("child").expect("child");
    let refused = harness.service.admit_delegated("other").err();
    assert_eq!(
        refused.as_deref(),
        Some("host_resource_busy: Active agent session limit (2) reached.")
    );
    assert!(harness.service.admit_agent_start("next", "").is_err());
    assert_eq!(harness.service.agent_usage(), (1, 1));
    drop(child);
    assert!(harness.service.admit_delegated("other").is_ok());
    drop(thread);
}

impl Harness {
    fn new(manifests: Vec<AcpProviderManifest>) -> Self {
        let dir = TempDir::new().expect("temp dir");
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("host.db")).expect("open db"));
        let events = Arc::new(EventBus::new());
        let (_, rx) = events.subscribe_v3(true);
        let scrollback = Arc::new(TerminalScrollbackPersistence::with_defaults(Arc::clone(
            &db,
        )));
        let registry = Arc::new(SupervisorSessionRegistry::new());
        let hooks = Arc::new(HookCoordinator::new());
        let backend = Arc::new(MockBackend::new(&dir, manifests));
        let service = ThreadSessionService::with_backend(
            dir.path().to_path_buf(),
            Arc::clone(&db),
            Arc::clone(&events),
            Arc::clone(&scrollback),
            Arc::clone(&registry),
            hooks,
            Arc::clone(&backend) as Arc<dyn ProviderBackend>,
        );
        Self {
            _dir: dir,
            db,
            events,
            scrollback,
            registry,
            backend,
            service,
            rx,
        }
    }

    fn drain_events(&self) -> Vec<Value> {
        let mut out = Vec::new();
        while let Ok(msg) = self.rx.try_recv() {
            match msg {
                BusMessage::Shared(_, v)
                | BusMessage::Desktop(_, v)
                | BusMessage::TerminalOutput(v) => out.push(Arc::unwrap_or_clone(v)),
            }
        }
        out
    }

    fn wait_for_event<F>(&self, timeout: Duration, mut pred: F) -> Option<Value>
    where
        F: FnMut(&Value) -> bool,
    {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            match self
                .rx
                .recv_timeout(remaining.min(Duration::from_millis(50)))
            {
                Ok(msg) => {
                    let val = match msg {
                        BusMessage::Shared(_, v)
                        | BusMessage::Desktop(_, v)
                        | BusMessage::TerminalOutput(v) => Arc::unwrap_or_clone(v),
                    };
                    if pred(&val) {
                        return Some(val);
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        None
    }
}

fn gui_start_payload(thread_id: &str, agent_kind: &str, prompt: &str) -> Value {
    json!({
        "threadId": thread_id,
        "projectLocation": { "kind": "posix", "path": "/tmp" },
        "agentKind": agent_kind,
        "presentationMode": "gui",
        "config": {
            "model": "test-model",
            "browserMcp": true,
            "chromeMcp": true,
            "computerUse": true
        },
        "prompt": prompt,
        "initialSize": { "cols": 100, "rows": 30 }
    })
}

#[test]
fn a_running_lead_that_edits_is_reminded_during_its_turn() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    {
        let mut next = lock_unpoisoned(&h.backend.next_state);
        next.lane = RuntimeLane::NodeSidecar;
        next.takes_turn_context = true;
    }
    let mut payload = gui_start_payload("t-lead", "mock-acp", "build it");
    payload["config"] = json!({"model":"test-model", "crossagentMcp":true,
        "crew":{"version":1, "policy":"crew-first", "roles":[
            {"id":"build", "label":"Build", "selection":{"agentKind":"a", "model":"m"}}]}});
    h.service.dispatch("startThread", &payload).expect("start");
    let handle = h.backend.latest_handle();
    let turn_id = handle
        .calls()
        .into_iter()
        .find_map(|call| match call {
            RecordedCall::StartTurn { turn_id, .. } => Some(turn_id),
            _ => None,
        })
        .expect("turn");
    handle
        .sink
        .on_runtime_event(json!({"type":"turn.started", "turnId":turn_id}));
    for file in ["a", "b", "c"] {
        handle
            .sink
            .on_runtime_event(json!({"type":"item.started", "itemId":file,
            "itemType":"file_change", "payload":{"path":file}}));
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while lock_unpoisoned(&handle.state).turn_context.is_empty() {
        assert!(Instant::now() < deadline, "no reminder");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        lock_unpoisoned(&handle.state).turn_context,
        [
            "[crew] You edited project files directly this turn. If independent work remains, consider handing it to spawn_agent role=build to save tokens and context."
        ]
    );
}

#[test]
fn an_invoked_shared_skill_reaches_a_provider_that_cannot_load_it() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    lock_unpoisoned(&h.backend.next_state).supports_native_steer = true;
    h.service.set_plugins(Arc::new(
        super::super::skills_plugins::SkillsPluginsService::new(
            h._dir.path().to_path_buf(),
            Arc::clone(&h.events),
        ),
    ));
    // Unit tests keep skill folders under the service's data directory.
    let folder = h._dir.path().join("home/.agents/skills/review");
    std::fs::create_dir_all(&folder).unwrap();
    let file = folder.join("SKILL.md");
    std::fs::write(&file, "Check every line.").unwrap();
    let segments = json!([{
        "kind": "skill", "name": "review", "path": file.to_string_lossy(),
        "invocation": "/review", "provider": "agents", "scope": "global",
    }]);
    let mut payload = gui_start_payload("t", "mock-acp", "/review");
    payload["projectLocation"]["path"] = json!(h._dir.path().to_string_lossy());
    payload["segments"] = segments.clone();
    h.service.dispatch("startThread", &payload).expect("start");
    h.service
        .dispatch(
            "sendThreadInput",
            &json!({"threadId": "t", "prompt": "/review", "segments": segments, "config": {}}),
        )
        .expect("steer");

    let prompts: Vec<String> = h
        .backend
        .latest_handle()
        .calls()
        .into_iter()
        .filter_map(|call| match call {
            RecordedCall::StartTurn { prompt, .. } | RecordedCall::SteerTurn { prompt, .. } => {
                Some(prompt)
            }
            _ => None,
        })
        .collect();
    assert_eq!(prompts.len(), 2, "{prompts:?}");
    for prompt in &prompts {
        assert!(
            prompt.starts_with("/review\n\nThe user invoked"),
            "{prompt}"
        );
        assert!(prompt.ends_with("Check every line.\n</skill>"), "{prompt}");
    }
}

#[test]
fn chrome_mcp_is_not_granted_to_wsl() {
    let h = Harness::new(Vec::new());
    h.service.set_extra_env(&BTreeMap::from([
        ("PORACODE_CHROME_MCP_URL".to_owned(), "invalid".to_owned()),
        ("PORACODE_CHROME_MCP_TOKEN".to_owned(), "fixture".to_owned()),
    ]));
    let config = json!({"chromeMcp": true});
    let policies = (Vec::new(), HashMap::new());
    let mut mcp = LaunchMcp::default();
    h.service
        .inner
        .add_missing_builtins(&mut mcp, "thread", None, &config, &policies, true)
        .expect("WSL skips Chrome");
    assert!(mcp.builtins.is_empty());
    assert!(mcp.browser_access.is_empty());
    assert!(
        h.service
            .inner
            .add_missing_builtins(&mut mcp, "thread", None, &config, &policies, false)
            .is_err()
    );
}

#[test]
fn plugin_mcp_launch_and_refresh_respect_project_and_thread_overrides() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    lock_unpoisoned(&h.backend.next_state).lane = RuntimeLane::OpenCodeHttpSse;
    let plugin = h._dir.path().join("plugins/demo");
    std::fs::create_dir_all(&plugin).unwrap();
    std::fs::write(plugin.join("plugin.json"), r#"{"name":"demo"}"#).unwrap();
    std::fs::write(
        plugin.join("mcp.json"),
        r#"{"mcpServers":{"docs":{"type":"streamable-http","url":"https://example.test/mcp"}}}"#,
    )
    .unwrap();
    h.service.set_plugins(Arc::new(
        super::super::skills_plugins::SkillsPluginsService::new(
            h._dir.path().to_path_buf(),
            Arc::clone(&h.events),
        ),
    ));
    h.db.update_shared_settings(
        &json!({"installedPlugins":{"demo":{"enabled":true,"disabledMcpServerNames":[]}}}),
        None,
        &h.events,
    )
    .unwrap();
    h.db.upsert_project(
        &json!({"id":"p", "name":"Project", "location":{"kind":"posix","path":"/tmp"}, "pluginOverrides":{"demo":false}, "createdAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("project");
    h.db.upsert_thread(
        &json!({"id":"t", "projectId":"p", "title":"Thread", "agentKind":"mock-acp", "config":{}, "status":"idle", "attention":"none", "createdAt":"2026-01-01T00:00:00.000Z", "updatedAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("thread");
    let mut payload = gui_start_payload("t", "mock-acp", "");
    payload["config"]["pluginOverrides"] = json!({"demo":true});
    h.service.dispatch("startThread", &payload).expect("start");
    assert_eq!(
        h.backend.opened_configs()[0].user_mcp_servers[0].id,
        "plugin:demo:docs"
    );
    let handle = h.backend.latest_handle();
    let current: Arc<dyn ProviderSessionHandle> = handle.clone();
    {
        let mut state = lock_unpoisoned(&h.service.inner.state);
        let session = state.sessions.get_mut("t").expect("session");
        session.update_config(&json!({}));
        session.active_turn_id = Some("turn".to_owned());
    }
    h.service
        .inner
        .start_structured_turn(&current, "t", "turn", "hello", &json!({}), None)
        .expect("refresh");
    assert!(
        handle
            .calls()
            .iter()
            .any(|call| matches!(call, RecordedCall::ReloadMcp { servers } if servers.is_empty()))
    );
}

#[test]
fn wsl_mcp_resolves_saved_and_remote_plugin_servers_only_on_supported_lanes() {
    assert!(supports_wsl_relay(RuntimeLane::CodexJsonRpc, "codex"));
    assert!(supports_wsl_relay(RuntimeLane::NodeSidecar, "claude"));
    assert!(!supports_wsl_relay(RuntimeLane::NodeSidecar, "cursor"));
    assert!(!supports_wsl_relay(RuntimeLane::ClaudeStreamJson, "claude"));
    assert!(supports_wsl_relay(RuntimeLane::Acp, "any"));
    assert!(!supports_wsl_relay(RuntimeLane::OpenCodeHttpSse, "any"));
    let h = Harness::new(Vec::new());
    let plugin = h._dir.path().join("plugins/demo");
    std::fs::create_dir_all(&plugin).unwrap();
    std::fs::write(plugin.join("plugin.json"), r#"{"name":"demo"}"#).unwrap();
    std::fs::write(
        plugin.join("mcp.json"),
        r#"{"mcpServers":{
            "remote":{"type":"streamable-http","url":"https://example.test/mcp"},
            "host":{"command":"node","args":["host.js"]}
        }}"#,
    )
    .unwrap();
    h.service.set_plugins(Arc::new(
        super::super::skills_plugins::SkillsPluginsService::new(
            h._dir.path().to_path_buf(),
            Arc::clone(&h.events),
        ),
    ));
    let settings = json!({
        "installedPlugins":{"demo":{"enabled":true}},
        "mcpServers":[
            {"id":"docs","name":"docs","enabled":true,
                "transport":{"type":"http","url":"https://docs.test/mcp","headers":{
                    "X-Key": h.service.inner.secrets.seal("opened").unwrap()}}},
            {"id":"broken","name":"broken","enabled":true,
                "transport":{"type":"http","url":"https://broken.test/mcp","headers":{
                    "X-Key": "lc-safe:v1:AAAA:AAAA:AAAA"}}}]
    });
    h.db.upsert_project(
        &json!({"id":"p","name":"Project","location":{"kind":"wsl","distro":"Ubuntu","linuxPath":"/home/fixture","uncPath":r"\\wsl.localhost\Ubuntu\home\fixture"},"createdAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("project");
    h.db.upsert_thread(
        &json!({"id":"t","projectId":"p","title":"Thread","agentKind":"codex","config":{},"status":"idle","attention":"none","createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("thread");
    let resolve = |scope, config: &Value| {
        h.service.inner.resolve_mcp_servers(
            &settings,
            "t",
            config,
            scope,
            McpAgent {
                provider_id: "codex",
                wsl_distro: None,
            },
            &mut Vec::new(),
        )
    };
    let servers = resolve(McpScope::WslRelay, &json!({})).unwrap();
    assert_eq!(
        servers
            .iter()
            .map(|server| server.id.as_str())
            .collect::<Vec<_>>(),
        ["docs", "plugin:demo:remote"]
    );
    assert!(matches!(
        &servers[0].transport,
        super::super::user_mcp::UserMcpTransport::Http { headers, .. } if headers["X-Key"] == "opened"
    ));
    assert!(resolve(McpScope::WslUnsupported, &json!({})).is_err());
    assert!(
        resolve(
            McpScope::WslRelay,
            &json!({"mcpServerOverrides":{"docs":false},"pluginOverrides":{"demo":false}})
        )
        .unwrap()
        .is_empty()
    );
}

#[test]
fn opencode_refresh_checks_launch_scope_and_current_handle() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    lock_unpoisoned(&h.backend.next_state).lane = RuntimeLane::OpenCodeHttpSse;
    h.db.upsert_project(
        &json!({"id":"p", "name":"Project", "location":{"kind":"posix","path":"/tmp"}, "createdAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("project");
    h.db.upsert_thread(
        &json!({"id":"t", "projectId":"p", "title":"Thread", "agentKind":"opencode", "config":{}, "status":"idle", "attention":"none", "createdAt":"2026-01-01T00:00:00.000Z", "updatedAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("thread");
    let mut payload = gui_start_payload("t", "opencode", "");
    payload["projectLocation"] = json!({"kind":"wsl","linuxPath":"/tmp","distro":"fixture"});
    h.service.dispatch("startThread", &payload).expect("start");
    let old: Arc<dyn ProviderSessionHandle> = h.backend.latest_handle();
    h.db.update_shared_settings(
        &json!({"mcpServers":[{"id":"docs","name":"docs","enabled":true,
            "transport":{"type":"stdio","command":"docs-server","args":[]}}]}),
        None,
        &h.events,
    )
    .expect("settings");
    let refresh = |handle: &Arc<dyn ProviderSessionHandle>, config: &Value| {
        {
            let mut state = lock_unpoisoned(&h.service.inner.state);
            let session = state.sessions.get_mut("t").expect("session");
            session.update_config(config);
            session.active_turn_id = Some("turn".to_owned());
        }
        h.service
            .inner
            .start_structured_turn(handle, "t", "turn", "hello", config, None)
    };
    // The chat runs on without the server, and says so once.
    h.drain_events();
    refresh(&old, &json!({})).expect("turn without the server");
    refresh(&old, &json!({})).expect("turn without the server");
    h.service.flush_runtime_events("t");
    let warnings = warning_messages(&h.drain_events());
    assert_eq!(
        warnings,
        [json!(
            "opencode cannot reach MCP servers from inside WSL, so this chat started without them: docs."
        )]
    );
    let local = gui_start_payload("t", "opencode", "");
    h.service.dispatch("startThread", &local).expect("replace");
    assert!(
        refresh(&old, &json!({}))
            .unwrap_err()
            .contains("Session changed")
    );
    let handle = h.backend.latest_handle();
    let current: Arc<dyn ProviderSessionHandle> = handle.clone();
    assert!(
        refresh(&current, &json!({"executionEnvironment":{"kind":"wsl"}}))
            .unwrap_err()
            .contains("WSL")
    );
    refresh(&current, &json!({"mcpServerOverrides":{"docs":false}})).expect("override");
    refresh(&current, &json!({})).expect("enabled");
    let reloads: Vec<_> = handle
        .calls()
        .into_iter()
        .filter_map(|call| match call {
            RecordedCall::ReloadMcp { servers } => Some(servers),
            _ => None,
        })
        .collect();
    assert_eq!(reloads, [vec![], vec!["docs".to_owned()]]);
}

/// The messages of the warnings a user sees: clients show only notices.
fn warning_messages(published: &[Value]) -> Vec<Value> {
    published
        .iter()
        .filter_map(|batch| batch["events"].as_array())
        .flatten()
        .filter(|event| event["type"] == "warning" && event["presentation"] == "notice")
        .map(|event| event["message"].clone())
        .collect()
}

#[test]
fn a_wsl_chat_without_the_relay_starts_and_names_the_servers_it_lacks() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    lock_unpoisoned(&h.backend.next_state).lane = RuntimeLane::OpenCodeHttpSse;
    h.db.upsert_project(
        &json!({"id":"p", "name":"Project", "location":{"kind":"posix","path":"/tmp"}, "createdAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("project");
    h.db.upsert_thread(
        &json!({"id":"t", "projectId":"p", "title":"Thread", "agentKind":"opencode", "config":{}, "status":"idle", "attention":"none", "createdAt":"2026-01-01T00:00:00.000Z", "updatedAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("thread");
    h.db.update_shared_settings(
        &json!({"mcpServers":[{"id":"docs","name":"docs","enabled":true,
            "transport":{"type":"stdio","command":"docs-server","args":[]}}]}),
        None,
        &h.events,
    )
    .expect("settings");
    let mut payload = gui_start_payload("t", "opencode", "");
    payload["projectLocation"] = json!({"kind":"wsl","linuxPath":"/tmp","distro":"fixture"});
    h.service.dispatch("startThread", &payload).expect("start");
    h.service.flush_runtime_events("t");
    let warnings = warning_messages(&h.drain_events());
    assert_eq!(
        warnings,
        [json!(
            "opencode cannot reach MCP servers from inside WSL, so this chat started without them: docs."
        )]
    );
}

#[test]
fn a_chat_names_the_mcp_servers_whose_secrets_could_not_be_opened() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    // A lane that reads the servers again before each turn.
    lock_unpoisoned(&h.backend.next_state).lane = RuntimeLane::OpenCodeHttpSse;
    h.db.upsert_project(
        &json!({"id":"p", "name":"Project", "location":{"kind":"posix","path":"/tmp"}, "createdAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("project");
    h.db.upsert_thread(
        &json!({"id":"t", "projectId":"p", "title":"Thread", "agentKind":"opencode", "config":{}, "status":"idle", "attention":"none", "createdAt":"2026-01-01T00:00:00.000Z", "updatedAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("thread");
    let server = |name: &str, key: &str| {
        json!({"id":name,"name":name,"enabled":true,
            "transport":{"type":"http","url":"https://example.test/mcp","headers":{"X-Key":key}}})
    };
    let save = |servers: Vec<Value>| {
        h.db.update_shared_settings(&json!({"mcpServers":servers}), None, &h.events)
            .expect("settings");
    };
    let sealed = "lc-safe:v1:AAAA:AAAA:AAAA";
    save(vec![server("docs", "plain"), server("broken", sealed)]);
    h.drain_events();
    h.service
        .dispatch("startThread", &gui_start_payload("t", "opencode", ""))
        .expect("start");
    h.service.flush_runtime_events("t");
    let warning = |names: &str| {
        json!(format!(
            "A saved secret could not be opened, so this chat runs without these MCP servers: {names}. Enter the secret again in Settings."
        ))
    };
    assert_eq!(warning_messages(&h.drain_events()), [warning("broken")]);
    assert_eq!(h.backend.opened_configs()[0].user_mcp_servers.len(), 1);

    // Said again only when the set of servers changes.
    let handle: Arc<dyn ProviderSessionHandle> = h.backend.latest_handle();
    let turn = || {
        {
            let mut state = lock_unpoisoned(&h.service.inner.state);
            let session = state.sessions.get_mut("t").expect("session");
            session.update_config(&json!({}));
            session.active_turn_id = Some("turn".to_owned());
        }
        h.service
            .inner
            .start_structured_turn(&handle, "t", "turn", "hello", &json!({}), None)
            .expect("turn");
        h.service.flush_runtime_events("t");
        warning_messages(&h.drain_events())
    };
    assert!(turn().is_empty());
    save(vec![server("broken", sealed), server("other", sealed)]);
    assert_eq!(turn(), [warning("broken, other")]);
}

#[test]
fn gui_launch_resolves_saved_mcp_before_retiring_the_incumbent() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.db.upsert_project(
        &json!({"id":"p", "name":"Project", "location":{"kind":"posix","path":"/tmp"}, "createdAt":"2026-01-01T00:00:00.000Z"}),
        0,
        &h.events,
    ).expect("project");
    h.db.upsert_thread(
        &json!({"id":"t", "projectId":"p", "title":"Thread", "agentKind":"mock-acp", "config":{}, "status":"idle", "attention":"none", "createdAt":"2026-01-01T00:00:00.000Z", "updatedAt":"2026-01-01T00:00:00.000Z"}),
        0,
        &h.events,
    ).expect("thread");
    h.db.update_shared_settings(
        &json!({"mcpServers":[{
            "id":"docs", "name":"docs", "enabled":true,
            "transport":{"type":"stdio", "command":"docs-server", "args":[]}
        }]}),
        None,
        &h.events,
    )
    .expect("settings");
    let payload = gui_start_payload("t", "mock-acp", "hello");
    h.service.dispatch("startThread", &payload).expect("start");
    assert_eq!(h.backend.opened_configs()[0].user_mcp_servers[0].id, "docs");
    let handle = h.backend.latest_handle();
    h.db.update_shared_settings(
        &json!({"mcpServers":[{
            "id":"docs", "name":"docs", "enabled":true,
            "transport":{"type":"stdio", "command":"", "args":[]}
        }]}),
        None,
        &h.events,
    )
    .expect("invalid settings");
    assert!(h.service.dispatch("startThread", &payload).is_err());
    assert!(
        !handle
            .calls()
            .iter()
            .any(|call| matches!(call, RecordedCall::Close))
    );
    assert_eq!(h.backend.opened_configs().len(), 1);
}

#[test]
fn terminal_mcp_is_bound_to_the_provider_and_removed_on_exit() {
    const FIXTURE: &str = "PORACODE_TEST_TERMINAL_MCP";
    if std::env::var_os(FIXTURE).is_none() {
        let exe = std::env::current_exe().expect("test executable");
        let test = std::thread::current().name().expect("test name").to_owned();
        let status = std::process::Command::new(&exe)
            .args(["--exact", &test, "--nocapture"])
            .env(FIXTURE, "1")
            .env("PORACODE_MCP_RELAY_BIN", &exe)
            .status()
            .expect("test private launch with a fixture path");
        assert!(status.success());
        return;
    }
    let h = Harness::new(Vec::new());
    let builtin = McpServer::Http {
        name: "computer_use".to_owned(),
        url: "http://127.0.0.1:1234/mcp".to_owned(),
        headers: vec![HttpHeader {
            name: "Authorization".to_owned(),
            value: "Bearer fixture-private".to_owned(),
        }],
    };
    let prepare = |provider| {
        TerminalMcpLaunch::prepare(
            provider,
            "no-such-cli",
            (".", &BTreeMap::new()),
            &Value::Null,
            None,
            LaunchMcp {
                builtins: vec![builtin.clone()],
                ..LaunchMcp::default()
            },
        )
        .expect("terminal MCP")
    };
    // Relay configurations staged before the launch live as long as it does,
    // whether or not the provider attaches anything itself.
    let staged = super::super::private_mcp::PrivateMcpFile::stage(b"relay").expect("staged");
    let path = staged.path().to_owned();
    let prepared = TerminalMcpLaunch::prepare(
        "opencode",
        "no-such-cli",
        (".", &BTreeMap::new()),
        &Value::Null,
        None,
        LaunchMcp {
            files: vec![staged],
            ..LaunchMcp::default()
        },
    )
    .expect("terminal MCP");
    assert!(path.exists() && prepared.files.len() == 1);
    drop(prepared);
    let codex = prepare("codex");
    let codex_path = codex
        .files
        .first()
        .expect("Codex private config")
        .path()
        .to_owned();
    assert!(codex_path.exists());
    assert!(codex.args.iter().any(|arg| arg.contains("--launch-file")));
    assert!(!codex.args.join(" ").contains("fixture-private"));
    assert!(codex.env.is_empty());
    let callbacks = h.service.build_terminal_callbacks(
        "codex".to_owned(),
        new_generation(),
        "codex-instance".to_owned(),
        codex.files,
        None,
    );
    (callbacks.on_exit)(Some(0));
    assert!(!codex_path.exists());
    let other = prepare("unregistered");
    assert!(other.args.is_empty() && other.env.is_empty());
    let claude = prepare("claude");
    let path = claude
        .files
        .first()
        .expect("private file")
        .path()
        .to_path_buf();
    assert_eq!(claude.args, ["--mcp-config", path.to_str().expect("path")]);
    assert!(path.exists());
    let callbacks = h.service.build_terminal_callbacks(
        "old".to_owned(),
        new_generation(),
        "old-instance".to_owned(),
        claude.files,
        None,
    );
    (callbacks.on_exit)(Some(0));
    assert!(!path.exists());
    (callbacks.on_exit)(None);
}

#[test]
fn handles_all_35_methods_and_const_matches() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    assert_eq!(THREAD_SESSION_METHODS.len(), 35);
    let unique: HashSet<&str> = THREAD_SESSION_METHODS.iter().copied().collect();
    assert_eq!(unique.len(), 35);
    for method in THREAD_SESSION_METHODS {
        assert!(h.service.handles_method(method), "missing {method}");
    }
    assert!(!h.service.handles_method("unknownMethod"));
    assert!(!h.service.handles_method("startShell"));
}

#[test]
fn codex_slash_commands_use_controls_and_server_turn_lifecycle() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("t-slash", "mock-acp", "/goal"),
        )
        .expect("start");
    let handle = h.backend.latest_handle();
    assert!(handle.calls().is_empty());
    assert_eq!(
        h.registry.get("t-slash").expect("idle").status(),
        ThreadStatus::Idle
    );

    h.service
        .dispatch(
            "sendThreadInput",
            &json!({
                "threadId": "t-slash", "prompt": "/goal finish the work", "config": {},
            }),
        )
        .expect("set goal");
    assert!(matches!(handle.calls().as_slice(),
        [RecordedCall::Goal { action, objective: Some(objective) }]
            if action == "replace" && objective == "finish the work"));
    handle
        .sink
        .on_runtime_event(json!({"type": "turn.started", "turnId": "auto-turn"}));
    assert_eq!(
        h.registry.get("t-slash").expect("working").status(),
        ThreadStatus::Working
    );

    h.service
        .dispatch(
            "sendThreadInput",
            &json!({
                "threadId": "t-slash", "prompt": "/compact", "config": {},
            }),
        )
        .expect("refuse compact");
    assert_eq!(handle.calls().len(), 1);
    assert!(h.drain_events().iter().any(|e| {
        e["type"] == "thread-runtime-events"
            && e["events"].as_array().is_some_and(|events| {
                events.iter().any(|event| {
                    event["type"] == "error"
                        && event["message"]
                            .as_str()
                            .is_some_and(|s| s.contains("can't compact"))
                })
            })
    }));

    h.service
        .dispatch(
            "setPendingSteer",
            &json!({
                "threadId": "t-slash", "prompt": "/goal pause", "config": {},
            }),
        )
        .expect("pause goal");
    assert!(
        matches!(handle.calls().last(), Some(RecordedCall::Goal { action, objective: None })
        if action == "pause")
    );
    handle.sink.on_runtime_event(
        json!({"type": "turn.completed", "turnId": "auto-turn", "state": "completed"}),
    );
    handle
        .sink
        .on_turn_completed("auto-turn", Some("completed"));
    assert_eq!(
        h.registry.get("t-slash").expect("idle").status(),
        ThreadStatus::Idle
    );
    h.service.clean_shutdown();
}

#[test]
fn goal_control_only_uses_supported_provider_commands() {
    assert_eq!(goal_control_prompt("devin", "resume"), Some("/goal resume"));
    assert_eq!(goal_control_prompt("devin", "clear"), Some("/goal clear"));
    assert_eq!(goal_control_prompt("grok", "pause"), Some("/goal pause"));
    assert_eq!(goal_control_prompt("grok", "resume"), Some("/goal resume"));
    assert_eq!(goal_control_prompt("grok", "clear"), Some("/goal clear"));
    assert_eq!(goal_control_prompt("devin", "pause"), None);
    for provider in ["claude", "codex", "devin", "grok", "unknown"] {
        assert_eq!(goal_control_prompt(provider, "edit"), None);
    }
    for action in ["pause", "resume", "clear"] {
        assert_eq!(goal_control_prompt("claude", action), None);
    }
}

#[cfg(unix)]
#[test]
fn terminal_goal_submission_respects_intervening_input() {
    let h = Harness::new(vec![]);
    h.service
        .dispatch(
            "startThread",
            &json!({
                "threadId": "goal-terminal", "projectLocation": {"kind":"posix","path":"/tmp"},
                "agentKind":"devin", "presentationMode":"terminal", "commandOverride":"/bin/sh",
                "argsOverride":["-c", "read line; printf 'received:%s\\n' \"$line\"; sleep 30"],
                "config":{"model":"auto"}, "prompt":"", "initialSize":{"cols":90,"rows":25}
            }),
        )
        .expect("start terminal");
    std::thread::scope(|scope| {
        let goal = scope.spawn(|| {
            h.service.dispatch(
                "controlThreadGoal",
                &json!({
                    "threadId":"goal-terminal", "action":"clear"
                }),
            )
        });
        assert!(
            h.wait_for_event(Duration::from_secs(3), |event| {
                event["type"] == "thread-output"
                    && event["threadId"] == "goal-terminal"
                    && event["data"]
                        .as_str()
                        .is_some_and(|data| data.contains("/goal clear"))
            })
            .is_some()
        );
        h.service
            .write_terminal(&json!({"threadId":"goal-terminal", "data":"X"}))
            .expect("write intervening input");
        assert!(goal.join().expect("goal thread").is_err());
    });
    h.service
        .write_terminal(&json!({"threadId":"goal-terminal", "data":"\r"}))
        .expect("submit user input");
    assert!(
        h.wait_for_event(Duration::from_secs(3), |event| {
            event["type"] == "thread-output"
                && event["threadId"] == "goal-terminal"
                && event["data"]
                    .as_str()
                    .is_some_and(|data| data.contains("received:") && data.contains('X'))
        })
        .is_some()
    );
}

#[cfg(unix)]
#[test]
fn terminal_goal_rejects_a_second_pending_submission() {
    let h = Harness::new(vec![]);
    h.service
        .dispatch(
            "startThread",
            &json!({
                "threadId": "goal-terminal", "projectLocation": {"kind":"posix","path":"/tmp"},
                "agentKind":"devin", "presentationMode":"terminal", "commandOverride":"/bin/sh",
                "argsOverride":["-c", "read line; sleep 30"],
                "config":{"model":"auto"}, "prompt":"", "initialSize":{"cols":90,"rows":25}
            }),
        )
        .expect("start terminal");
    std::thread::scope(|scope| {
        let goal = scope.spawn(|| {
            h.service.dispatch(
                "controlThreadGoal",
                &json!({
                    "threadId":"goal-terminal", "action":"clear"
                }),
            )
        });
        assert!(
            h.wait_for_event(Duration::from_secs(3), |event| {
                event["type"] == "thread-output"
                    && event["threadId"] == "goal-terminal"
                    && event["data"]
                        .as_str()
                        .is_some_and(|data| data.contains("/goal clear"))
            })
            .is_some()
        );
        assert!(
            h.service
                .dispatch(
                    "controlThreadGoal",
                    &json!({
                        "threadId":"goal-terminal", "action":"resume"
                    })
                )
                .is_err()
        );
        goal.join().expect("goal thread").expect("first goal");
    });
}

#[cfg(unix)]
#[test]
fn terminal_goal_submission_sends_delayed_enter() {
    let h = Harness::new(vec![]);
    h.service
        .dispatch(
            "startThread",
            &json!({
                "threadId": "goal-terminal", "projectLocation": {"kind":"posix","path":"/tmp"},
                "agentKind":"grok", "presentationMode":"terminal", "commandOverride":"/bin/sh",
                "argsOverride":["-c", "read line; printf 'received:%s\\n' \"$line\"; sleep 30"],
                "config":{"model":"auto"}, "prompt":"", "initialSize":{"cols":90,"rows":25}
            }),
        )
        .expect("start terminal");
    h.service
        .dispatch(
            "controlThreadGoal",
            &json!({
                "threadId":"goal-terminal", "action":"clear"
            }),
        )
        .expect("submit goal");
    assert!(
        h.wait_for_event(Duration::from_secs(3), |event| {
            event["type"] == "thread-output"
                && event["threadId"] == "goal-terminal"
                && event["data"]
                    .as_str()
                    .is_some_and(|data| data.contains("received:/goal clear"))
        })
        .is_some()
    );
}

#[cfg(unix)]
#[test]
fn terminal_claude_goal_control_refuses_without_writing_input() {
    let h = Harness::new(vec![]);
    h.service
        .dispatch(
            "startThread",
            &json!({
                "threadId": "goal-terminal", "projectLocation": {"kind":"posix","path":"/tmp"},
                "agentKind":"claude", "presentationMode":"terminal", "commandOverride":"/bin/sh",
                "argsOverride":["-c", "read line; printf 'received:%s\\n' \"$line\"; sleep 30"],
                "config":{"model":"auto"}, "prompt":"", "initialSize":{"cols":90,"rows":25}
            }),
        )
        .expect("start terminal");
    for action in ["pause", "resume", "clear", "edit"] {
        let result = h.service.dispatch(
            "controlThreadGoal",
            &json!({
                "threadId":"goal-terminal", "action":action, "objective":"arbitrary input"
            }),
        );
        assert!(result.is_err());
    }
    h.service
        .dispatch(
            "sendThreadInput",
            &json!({
                "threadId":"goal-terminal", "prompt":"sentinel", "config":{"model":"auto"}
            }),
        )
        .expect("send sentinel");
    let output = h.wait_for_event(Duration::from_secs(3), |event| {
        event["type"] == "thread-output"
            && event["threadId"] == "goal-terminal"
            && event["data"]
                .as_str()
                .is_some_and(|data| data.contains("received:sentinel"))
    });
    assert!(output.is_some());
}

#[cfg(unix)]
#[test]
fn presentation_mode_terminal_opens_pty_streams_output_and_updates_scrollback() {
    let h = Harness::new(vec![]);
    let res = h
        .service
        .dispatch(
            "startThread",
            &json!({
                "threadId": "term-1",
                "projectLocation": { "kind": "posix", "path": "/tmp" },
                "agentKind": "mock-cli",
                "presentationMode": "terminal",
                "commandOverride": "/bin/sh",
                "argsOverride": ["-c", "printf 'hello-pty\\n'; read line; printf 'echo:%s\\n' \"$line\"; read line"],
                "config": { "model": "auto" },
                "prompt": "",
                "initialSize": { "cols": 90, "rows": 25 }
            }),
        )
        .expect("start terminal thread");
    assert_eq!(res, json!({ "threadId": "term-1" }));
    assert_eq!(h.backend.opened_configs().len(), 0);
    assert!(h.registry.get("term-1").is_some());

    let seen_hello = h.wait_for_event(Duration::from_secs(3), |ev| {
        ev.get("type") == Some(&json!("thread-output"))
            && ev.get("threadId") == Some(&json!("term-1"))
            && ev
                .get("data")
                .and_then(Value::as_str)
                .is_some_and(|s| s.contains("hello-pty"))
    });
    assert!(seen_hello.is_some(), "expected hello-pty in thread-output");

    let snapshots = h
        .service
        .dispatch("getThreadSnapshots", &json!({}))
        .expect("snapshots");
    assert_eq!(snapshots.as_array().map(Vec::len), Some(1));
    assert_eq!(snapshots[0]["threadStatusSource"], "terminal_parse");

    // stageThreadInput writes single line without submitting
    h.service
        .dispatch(
            "stageThreadInput",
            &json!({ "threadId": "term-1", "prompt": "staged\nvalue" }),
        )
        .expect("stage input");
    // sendThreadInput appends \r to submit
    h.service
        .dispatch(
            "sendThreadInput",
            &json!({
                "threadId": "term-1",
                "prompt": "",
                "segments": [{ "kind": "text", "content": "" }],
                "config": { "model": "auto" }
            }),
        )
        .expect_err("empty prompt without attachment rejected");
    h.service
        .dispatch(
            "sendThreadInput",
            &json!({
                "threadId": "term-1",
                "prompt": "world",
                "config": { "model": "auto" }
            }),
        )
        .expect("send input");

    let seen_echo = h.wait_for_event(Duration::from_secs(3), |ev| {
        ev.get("type") == Some(&json!("thread-output"))
            && ev
                .get("data")
                .and_then(Value::as_str)
                .is_some_and(|s| s.contains("echo:"))
    });
    assert!(seen_echo.is_some(), "expected echo: in thread-output");

    let scroll = h
        .service
        .read_terminal_scrollback("term-1")
        .expect("scrollback");
    assert!(scroll.contains("hello-pty"), "scrollback: {scroll:?}");

    h.service
        .resize_terminal(&json!({ "threadId": "term-1", "cols": 110, "rows": 32 }))
        .expect("resize");
    assert_eq!(h.service.read_terminal_size("term-1"), Some((110, 32)));

    let closed = h
        .service
        .dispatch("closeThreadConfirmed", &json!({ "threadId": "term-1" }))
        .expect("closeThreadConfirmed");
    assert_eq!(closed, json!({ "confirmed": true }));
    assert!(h.registry.get("term-1").is_none());
}

#[test]
fn deepseek_privacy_preference_reaches_the_provider() {
    let h = Harness::new(vec![fake_manifest("deepseek")]);
    h.db.update_shared_settings(
        &json!({"agentSettings":{"deepseek":{"uploadSessionLog":false,"codeMode":true}}}),
        None,
        &h.events,
    )
    .expect("settings");
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("private", "deepseek", "hello"),
        )
        .expect("start");
    assert_eq!(
        h.backend.opened_configs()[0].extra["agentSettings"]["uploadSessionLog"],
        false
    );
    assert_eq!(
        h.backend.opened_configs()[0].extra["agentSettings"]["codeMode"],
        true
    );
}

#[test]
fn chat_launches_carry_the_provider_agent_settings() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.db.update_shared_settings(
        &json!({"agentSettings":{"mock-acp":{"subagentModel":"small"}}}),
        None,
        &h.events,
    )
    .expect("settings");
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("settings", "mock-acp", "hello"),
        )
        .expect("start");
    assert_eq!(
        h.backend.opened_configs()[0].extra["agentSettings"],
        json!({"subagentModel":"small"})
    );
}

#[test]
fn only_a_clean_first_open_failure_proves_no_turn_was_delivered() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    let launch = gui_start_payload("gui-1", "mock-acp", "hello");
    let start = || h.service.dispatch_thread_command("startThread", &launch);
    *lock_unpoisoned(&h.backend.open_error) = Some("sign in required".to_owned());
    assert!(
        matches!(start(), Err(ThreadCommandError::LaunchFailed(msg)) if msg == "sign in required")
    );
    assert!(!h.service.has_session("gui-1"));

    *lock_unpoisoned(&h.backend.open_error) = None;
    lock_unpoisoned(&h.backend.next_state).fail_start_turn = Some("turn interrupted".to_owned());
    assert!(matches!(start(), Err(ThreadCommandError::Other(_))));
    assert!(h.service.has_session("gui-1"));

    *lock_unpoisoned(&h.backend.open_error) = Some("replacement failed".to_owned());
    assert!(matches!(start(), Err(ThreadCommandError::Other(_))));
    let (_pending, _) = h.service.admit_agent_start("gui-1", "/tmp").unwrap();
    assert!(matches!(
        h.service
            .dispatch_thread_command("sendThreadInput", &launch),
        Err(ThreadCommandError::Other(_))
    ));
}

#[test]
fn worktree_cleanup_closes_only_its_agents() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    let root = h._dir.path().join("feature");
    for (id, directory) in [("owned", "feature/subdir"), ("other", "feature-other")] {
        let mut start = gui_start_payload(id, "mock-acp", "hello");
        start["worktreePath"] = json!(h._dir.path().join(directory));
        h.service.dispatch("startThread", &start).unwrap();
    }
    h.service
        .close_worktree_sessions(root.to_str().unwrap())
        .unwrap();
    assert!(!h.service.has_session("owned"));
    assert!(h.service.has_session("other"));
    assert!(
        h.backend
            .handle_at(0)
            .calls()
            .iter()
            .any(|c| matches!(c, RecordedCall::Close))
    );
    assert!(
        !h.backend
            .handle_at(1)
            .calls()
            .iter()
            .any(|c| matches!(c, RecordedCall::Close))
    );
}

#[test]
fn presentation_mode_gui_resolves_dispatcher_and_opens_structured_session() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    let res = h
        .service
        .dispatch(
            "startThread",
            &gui_start_payload("gui-1", "mock-acp", "hello structured"),
        )
        .expect("start gui thread");
    assert_eq!(res, json!({ "threadId": "gui-1" }));

    let configs = h.backend.opened_configs();
    assert_eq!(configs.len(), 1);
    assert_eq!(configs[0].provider_id, "mock-acp");
    assert_eq!(
        configs[0].launch_plan.as_ref().expect("launch_plan").lane,
        RuntimeLane::Acp
    );

    let handle = h.backend.latest_handle();
    assert!(handle.calls().iter().any(
        |c| matches!(c, RecordedCall::StartTurn { prompt, .. } if prompt == "hello structured")
    ));

    // ensureThreadRunning does not replace a live session
    let reopened = h
        .service
        .dispatch(
            "ensureThreadRunning",
            &gui_start_payload("gui-1", "mock-acp", ""),
        )
        .expect("ensureThreadRunning");
    assert_eq!(reopened, json!({ "threadId": "gui-1" }));
    assert_eq!(h.backend.opened_configs().len(), 1);

    // ensureThreadRunning accepts empty prompt/segments/userMessageItemId and hydrates from DB
    h.db.upsert_project(
        &json!({
            "id": "p-reopen",
            "name": "Reopen Repo",
            "location": { "kind": "posix", "path": "/tmp/reopen-repo" },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &h.events,
    )
    .expect("reopen project");
    h.db.upsert_thread(
        &json!({
            "id": "gui-db-reopen",
            "projectId": "p-reopen",
            "title": "Persisted thread",
            "agentKind": "mock-acp",
            "config": { "model": "persisted-model" },
            "sessionRef": { "providerSessionId": "persisted-sid-1", "discoveredAt": "2026-01-01T00:00:00.000Z" },
            "worktreePath": "/tmp/reopen-wt",
            "status": "idle",
            "attention": "none",
            "canResumeWithConfig": true,
            "archived": false,
            "done": false,
            "starred": false,
            "presentationMode": "gui",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "updatedAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &h.events,
    )
    .expect("reopen thread");
    let hydrated_reopen = h
        .service
        .dispatch(
            "ensureThreadRunning",
            &json!({
                "threadId": "gui-db-reopen",
                "prompt": "",
                "segments": [],
                "userMessageItemId": ""
            }),
        )
        .expect("ensureThreadRunning hydrated");
    assert_eq!(hydrated_reopen, json!({ "threadId": "gui-db-reopen" }));
    let opened_after_hydrate = h.backend.opened_configs();
    assert_eq!(opened_after_hydrate.len(), 2);
    assert_eq!(opened_after_hydrate[1].cwd, "/tmp/reopen-wt");
    assert_eq!(
        opened_after_hydrate[1].resume_session_id.as_deref(),
        Some("persisted-sid-1")
    );
    assert_eq!(
        opened_after_hydrate[1].model.as_deref(),
        Some("persisted-model")
    );
    for bad_reopen in [
        json!({ "threadId": "gui-1", "prompt": "hi" }),
        json!({ "threadId": "gui-1", "segments": [{ "kind": "text", "text": "hi" }] }),
        json!({ "threadId": "gui-1", "providerSwitch": { "fromAgentKind": "claude" } }),
        json!({ "threadId": "gui-1", "userMessageItemId": "msg-1" }),
    ] {
        let err = h
            .service
            .dispatch("ensureThreadRunning", &bad_reopen)
            .expect_err("non-empty reopen must fail");
        assert!(err.contains("Thread reopen"), "unexpected error: {err}");
    }

    // stageThreadInput rejects GUI threads
    let err = h
        .service
        .dispatch(
            "stageThreadInput",
            &json!({ "threadId": "gui-1", "prompt": "hi" }),
        )
        .expect_err("stageThreadInput must reject GUI");
    assert!(err.contains("terminal-native"));

    // on_session_ref & resolveMcpSessionIdentity
    handle.sink.on_session_ref("provider-sess-42");
    h.drain_events();
    handle.sink.on_session_ref("provider-sess-42");
    assert!(
        !h.drain_events()
            .iter()
            .any(|event| event["type"] == "thread-state" && event["threadId"] == "gui-1")
    );
    let identity = h
        .service
        .dispatch(
            "resolveMcpSessionIdentity",
            &json!({
                "metadata": { "sessionId": "provider-sess-42" },
                "serverId": "browser"
            }),
        )
        .expect("resolveMcpSessionIdentity");
    assert_eq!(identity["threadId"], "gui-1");
    assert_eq!(identity["title"], "hello structured");

    // Runtime event emission
    handle.sink.on_runtime_event(json!({
        "type": "content.delta",
        "itemId": "asst-1",
        "stream": "assistant_text",
        "delta": "hi there"
    }));
    h.service.flush_runtime_events("gui-1");
    let events = h.drain_events();
    assert!(events.iter().any(|ev| {
        ev.get("type") == Some(&json!("thread-runtime-events"))
            && ev["events"].as_array().is_some_and(|arr| {
                arr.iter()
                    .any(|item| item.get("delta") == Some(&json!("hi there")))
            })
    }));
}

#[test]
fn generation_fencing_drops_stale_callbacks_after_replacement() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch("startThread", &gui_start_payload("t-fence", "mock-acp", ""))
        .expect("start gen 1");
    let handle1 = h.backend.handle_at(0);
    let gen1 = h
        .registry
        .get("t-fence")
        .expect("gen1 registered")
        .generation();

    // Replace with gen 2
    h.service
        .dispatch("startThread", &gui_start_payload("t-fence", "mock-acp", ""))
        .expect("start gen 2");
    let gen2 = h
        .registry
        .get("t-fence")
        .expect("gen2 registered")
        .generation();
    assert_ne!(gen1, gen2);

    // Fire stale gen 1 callbacks
    handle1
        .sink
        .on_status_change(ThreadStatus::Error, ThreadAttention::Error);
    handle1.sink.on_runtime_event(json!({
        "type": "warning",
        "message": "stale"
    }));
    handle1.sink.on_exit(Some(1), Some("stale exit"));

    let current = h.registry.get("t-fence").expect("gen2 still live");
    assert_eq!(current.generation(), gen2);
    assert_eq!(current.status(), ThreadStatus::Idle);
}

#[test]
fn a_session_publishes_its_controls_and_a_replacement_retires_them() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    let start = gui_start_payload("t-controls", "mock-acp", "");
    h.service
        .dispatch("startThread", &start)
        .expect("start gen 1");
    let states = |h: &Harness| -> Vec<Value> {
        h.drain_events()
            .into_iter()
            .filter(|event| event["type"] == "thread-state")
            .map(|event| event["sessionConfigOptions"].clone())
            .collect()
    };
    assert!(states(&h).iter().all(Value::is_null));

    let inventory = json!([{"type":"boolean", "id":"web", "currentValue":true}]);
    let first = h.backend.handle_at(0);
    first.sink.on_session_config_options(inventory.clone());
    first.sink.on_session_config_options(inventory.clone());
    assert_eq!(states(&h), std::slice::from_ref(&inventory));
    // Snapshot rows read from the database take the same pickers.
    assert_eq!(
        h.service.session_config_entries()["t-controls"],
        json!({ "agentKind": "mock-acp", "options": inventory })
    );

    h.service
        .dispatch("startThread", &start)
        .expect("start gen 2");
    let replaced = h.drain_events();
    assert!(replaced.iter().any(|event| {
        event["type"] == "thread-state" && event.get("sessionConfigOptions") == Some(&Value::Null)
    }));
    first.sink.on_session_config_options(inventory);
    assert!(states(&h).is_empty());
}

#[test]
fn reconnect_reads_live_background_tasks_and_follow_up_queue() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("reconnect", "mock-acp", "working"),
        )
        .unwrap();
    h.service
        .dispatch(
            "queueThreadFollowUp",
            &json!({
                "threadId": "reconnect",
                "prompt": "next",
                "config": { "model": "test-model" }
            }),
        )
        .unwrap();
    let tasks = vec![json!({"id": "task-1", "status": "running"})];
    lock_unpoisoned(&h.service.inner.state)
        .sessions
        .get_mut("reconnect")
        .unwrap()
        .background_tasks = tasks.clone();
    assert_eq!(h.service.read_thread_background_tasks("reconnect"), tasks);
    let queue = h
        .service
        .dispatch("getThreadFollowUpQueue", &json!({"threadId": "reconnect"}))
        .unwrap();
    assert_eq!(queue["items"][0]["prompt"], "next");
    assert_eq!(
        h.service.read_thread_background_tasks("missing"),
        Vec::<Value>::new()
    );
    assert!(
        h.service
            .dispatch("getThreadFollowUpQueue", &json!({"threadId": "missing"}))
            .unwrap()
            .is_null()
    );
}
#[test]
fn follow_up_queue_fifo_reorder_edit_pause_resume_and_drain_on_turn_completed() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("t-q", "mock-acp", "turn 1"),
        )
        .expect("start");
    let handle = h.backend.latest_handle();

    // Thread is currently Working from initial prompt. Queue 3 follow-ups.
    for label in ["first", "second", "third"] {
        h.service
            .dispatch(
                "queueThreadFollowUp",
                &json!({
                    "threadId": "t-q",
                    "prompt": label,
                    "config": { "model": "test-model" }
                }),
            )
            .expect("queue follow-up");
    }

    let q = h
        .service
        .dispatch("getThreadFollowUpQueue", &json!({ "threadId": "t-q" }))
        .expect("get queue");
    assert_eq!(q["paused"], false);
    let items = q["items"].as_array().expect("items");
    assert_eq!(items.len(), 3);
    let id1 = items[0]["id"].as_str().unwrap().to_owned();
    let id2 = items[1]["id"].as_str().unwrap().to_owned();
    let id3 = items[2]["id"].as_str().unwrap().to_owned();
    let staged2 = items[1]["stagedAt"].as_u64().unwrap();

    // Reorder third before first
    h.service
        .dispatch(
            "reorderQueuedThreadFollowUp",
            &json!({ "threadId": "t-q", "id": id3, "beforeId": id1 }),
        )
        .expect("reorder");

    // Edit without pause + wrong token fails; pause then edit succeeds
    assert!(
        h.service
            .dispatch(
                "editQueuedThreadFollowUp",
                &json!({
                    "threadId": "t-q",
                    "id": id2,
                    "expectedStagedAt": staged2,
                    "prompt": "second-edited"
                })
            )
            .is_err()
    );
    h.service
        .dispatch(
            "pauseThreadFollowUps",
            &json!({ "threadId": "t-q", "id": id2 }),
        )
        .expect("pause");
    h.service
        .dispatch(
            "editQueuedThreadFollowUp",
            &json!({
                "threadId": "t-q",
                "id": id2,
                "expectedStagedAt": staged2,
                "prompt": "second-edited"
            }),
        )
        .expect("edit while paused");
    h.service
        .dispatch(
            "removeQueuedThreadFollowUp",
            &json!({ "threadId": "t-q", "id": id1 }),
        )
        .expect("remove id1");

    // Completing turn while paused does NOT drain
    let turn_id = lock_unpoisoned(&h.service.inner.state)
        .sessions
        .get("t-q")
        .expect("session")
        .active_turn_id
        .clone()
        .expect("turn");
    handle.sink.on_turn_completed(&turn_id, Some("end_turn"));
    let q_paused = h
        .service
        .dispatch("getThreadFollowUpQueue", &json!({ "threadId": "t-q" }))
        .expect("get paused queue");
    assert_eq!(q_paused["items"].as_array().unwrap().len(), 2);

    // Resuming drains head (id3 = "third")
    h.service
        .dispatch("resumeThreadFollowUps", &json!({ "threadId": "t-q" }))
        .expect("resume");
    assert!(
        handle
            .calls()
            .iter()
            .any(|c| { matches!(c, RecordedCall::StartTurn { prompt, .. } if prompt == "third") })
    );
    let q_after = h
        .service
        .dispatch("getThreadFollowUpQueue", &json!({ "threadId": "t-q" }))
        .expect("get queue after drain");
    assert_eq!(q_after["items"].as_array().unwrap().len(), 1);
    assert_eq!(q_after["items"][0]["prompt"], "second-edited");
}

#[test]
fn pending_steer_replace_latest_and_drain_and_clear() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("t-steer", "mock-acp", "initial"),
        )
        .expect("start");
    let handle = h.backend.latest_handle();

    // Stage first steer while Working -> triggers interrupt
    h.service
        .dispatch(
            "setPendingSteer",
            &json!({
                "threadId": "t-steer",
                "prompt": "steer-1",
                "config": { "model": "test-model" }
            }),
        )
        .expect("steer 1");
    // Replace-latest with steer-2
    h.service
        .dispatch(
            "setPendingSteer",
            &json!({
                "threadId": "t-steer",
                "prompt": "steer-2",
                "config": { "model": "test-model" }
            }),
        )
        .expect("steer 2");
    assert!(
        handle
            .calls()
            .iter()
            .any(|c| matches!(c, RecordedCall::Interrupt { .. }))
    );

    // Completing turn drains only steer-2
    let turn_id = lock_unpoisoned(&h.service.inner.state)
        .sessions
        .get("t-steer")
        .expect("session")
        .active_turn_id
        .clone()
        .expect("turn");
    handle.sink.on_turn_completed(&turn_id, Some("cancelled"));
    let starts: Vec<String> = handle
        .calls()
        .into_iter()
        .filter_map(|c| match c {
            RecordedCall::StartTurn { prompt, .. } => Some(prompt),
            _ => None,
        })
        .collect();
    assert_eq!(starts, vec!["initial".to_owned(), "steer-2".to_owned()]);

    // Clear pending steer before turn completes
    h.service
        .dispatch(
            "setPendingSteer",
            &json!({
                "threadId": "t-steer",
                "prompt": "steer-3",
                "config": { "model": "test-model" }
            }),
        )
        .expect("steer 3");
    h.service
        .dispatch("clearPendingSteer", &json!({ "threadId": "t-steer" }))
        .expect("clearPendingSteer");
    let turn_id = lock_unpoisoned(&h.service.inner.state)
        .sessions
        .get("t-steer")
        .expect("session")
        .active_turn_id
        .clone()
        .expect("turn");
    handle.sink.on_turn_completed(&turn_id, Some("cancelled"));
    let starts_after: Vec<String> = handle
        .calls()
        .into_iter()
        .filter_map(|c| match c {
            RecordedCall::StartTurn { prompt, .. } => Some(prompt),
            _ => None,
        })
        .collect();
    assert_eq!(
        starts_after,
        vec!["initial".to_owned(), "steer-2".to_owned()]
    );
}

#[test]
fn revert_anchors_and_rollback() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch("startThread", &gui_start_payload("t-rev", "mock-acp", ""))
        .expect("start");
    let handle = h.backend.latest_handle();

    let anchor_res = h
        .service
        .dispatch(
            "createRevertAnchor",
            &json!({ "threadId": "t-rev", "numTurns": 2 }),
        )
        .expect("createRevertAnchor");
    assert_eq!(anchor_res["anchor"]["version"], 1);
    assert_eq!(anchor_res["anchor"]["data"], json!({ "turn": 2 }));

    h.service
        .dispatch(
            "restoreToRevertAnchor",
            &json!({ "threadId": "t-rev", "anchor": anchor_res["anchor"] }),
        )
        .expect("restoreToRevertAnchor");
    h.service
        .dispatch(
            "rollbackThreadConversation",
            &json!({ "threadId": "t-rev", "numTurns": 1 }),
        )
        .expect("rollback");

    // Refuses while working
    handle
        .sink
        .on_status_change(ThreadStatus::Working, ThreadAttention::Working);
    assert!(
        h.service
            .dispatch(
                "createRevertAnchor",
                &json!({ "threadId": "t-rev", "numTurns": 1 })
            )
            .is_err()
    );
}

#[test]
fn server_requests_app_thread_requests_and_controlled_execution() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);

    // 1. Controlled execution prepare -> start -> request qualify/read/respond -> cancel
    let prep = h
        .service
        .dispatch(
            "controlThreadExecution",
            &json!({ "version": 2, "action": "prepare", "threadId": "t-ctrl" }),
        )
        .expect("prepare");
    assert_eq!(prep["state"], "prepared");
    let op_id = prep["operationId"].as_str().unwrap().to_owned();

    // Direct sendThreadInput must be refused while owned
    assert!(
        h.service
            .dispatch(
                "sendThreadInput",
                &json!({
                    "threadId": "t-ctrl",
                    "prompt": "direct",
                    "config": { "model": "test-model" }
                })
            )
            .is_err()
    );

    let started = h
        .service
        .dispatch(
            "controlThreadExecution",
            &json!({
                "version": 2,
                "action": "start",
                "operationId": op_id,
                "launch": gui_start_payload("t-ctrl", "mock-acp", "go")
            }),
        )
        .expect("start controlled");
    assert_eq!(started["state"], "started");

    let handle = h.backend.latest_handle();
    handle
        .sink
        .on_status_change(ThreadStatus::Working, ThreadAttention::Working);
    let status = || {
        let state = lock_unpoisoned(&h.service.inner.state);
        let session = state.sessions.get("t-ctrl").expect("session");
        (session.status, session.attention)
    };
    handle.sink.on_runtime_event(json!({
        "type":"request.opened", "requestId":"temporary-question",
        "requestType":"tool_user_input", "payload":{}
    }));
    assert_eq!(
        status(),
        (ThreadStatus::NeedsReply, ThreadAttention::NeedsReply)
    );
    handle.sink.on_runtime_event(json!({
        "type":"request.opened", "requestId":"temporary-approval",
        "requestType":"command_execution_approval", "payload":{}
    }));
    assert_eq!(
        status(),
        (ThreadStatus::NeedsApproval, ThreadAttention::NeedsApproval)
    );
    h.service
        .inner
        .finish_request("t-ctrl", "temporary-approval", "stale", true);
    assert_eq!(
        status(),
        (ThreadStatus::NeedsApproval, ThreadAttention::NeedsApproval)
    );
    handle.sink.on_runtime_event(json!({
        "type":"request.resolved", "requestId":"temporary-approval"
    }));
    assert_eq!(
        status(),
        (ThreadStatus::NeedsReply, ThreadAttention::NeedsReply)
    );
    handle.sink.on_runtime_event(json!({
        "type":"request.resolved", "requestId":"temporary-question"
    }));
    assert_eq!(status(), (ThreadStatus::Working, ThreadAttention::Working));
    handle.sink.on_runtime_event(json!({
        "type": "request.opened",
        "requestId": "req-1",
        "requestType": "command_execution_approval",
        "payload": {
            "summary": "Run test",
            "options": [{ "optionId": "allow_once", "label": "Allow" }]
        }
    }));

    let qual = h
        .service
        .dispatch(
            "controlledThreadRequest",
            &json!({
                "version": 2,
                "operationId": op_id,
                "threadId": "t-ctrl",
                "action": "qualify"
            }),
        )
        .expect("qualify");
    assert_eq!(qual["state"], "qualified");

    let read_req = h
        .service
        .dispatch(
            "controlledThreadRequest",
            &json!({
                "version": 2,
                "operationId": op_id,
                "threadId": "t-ctrl",
                "action": "read",
                "requestId": "req-1"
            }),
        )
        .expect("read");
    let req_token = read_req["request"]["requestToken"]
        .as_str()
        .unwrap()
        .to_owned();

    let resp = h
        .service
        .dispatch(
            "controlledThreadRequest",
            &json!({
                "version": 2,
                "operationId": op_id,
                "threadId": "t-ctrl",
                "action": "respond",
                "requestId": "req-1",
                "requestToken": req_token,
                "response": { "optionId": "allow_once" }
            }),
        )
        .expect("respond");
    assert_eq!(resp["state"], "responded");
    assert_eq!(status(), (ThreadStatus::Working, ThreadAttention::Working));

    let cancelled = h
        .service
        .dispatch(
            "controlThreadExecution",
            &json!({ "version": 2, "action": "cancel", "operationId": op_id }),
        )
        .expect("cancel");
    assert_eq!(cancelled["state"], "cancelled");
    assert_eq!(cancelled["confirmed"], true);

    // 2. Uncontrolled appThreadRequests + resolveThreadServerRequest
    h.service
        .dispatch("startThread", &gui_start_payload("t-app", "mock-acp", "hi"))
        .expect("start app thread");
    let h2 = h.backend.latest_handle();
    h2.sink.on_runtime_event(json!({
        "type": "request.opened",
        "requestId": "req-app-1",
        "requestType": "tool_call_approval",
        "payload": {
            "summary": "Allow tool?",
            "options": [{ "optionId": "allow_once", "label": "Allow" }]
        }
    }));
    let listed = h
        .service
        .dispatch(
            "appThreadRequests",
            &json!({
                "version": 1,
                "input": { "action": "list", "threadId": "t-app" }
            }),
        )
        .expect("list appThreadRequests");
    let token = listed["requests"][0]["requestToken"]
        .as_str()
        .unwrap()
        .to_owned();
    let replied = h
        .service
        .dispatch(
            "appThreadRequests",
            &json!({
                "version": 1,
                "input": {
                    "action": "reply",
                    "threadId": "t-app",
                    "requestId": "req-app-1",
                    "requestToken": token,
                    "reply": { "kind": "options", "optionIds": ["allow_once"] }
                }
            }),
        )
        .expect("reply appThreadRequests");
    assert_eq!(replied, json!({ "action": "reply", "submitted": true }));

    // reserveThreadExecution prepare/cancel
    let res_op = Uuid::new_v4().to_string();
    let r_prep = h
        .service
        .dispatch(
            "reserveThreadExecution",
            &json!({
                "version": 1,
                "action": "prepare",
                "operationId": res_op,
                "threadId": "t-res"
            }),
        )
        .expect("reserve prepare");
    assert_eq!(r_prep["state"], "prepared");
    let r_cancel = h
        .service
        .dispatch(
            "reserveThreadExecution",
            &json!({
                "version": 1,
                "action": "cancel",
                "operationId": res_op,
                "threadId": "t-res"
            }),
        )
        .expect("reserve cancel");
    assert_eq!(r_cancel["state"], "cancelled");
    assert_eq!(r_cancel["confirmed"], true);
}

#[test]
fn finished_runs_free_their_reservation() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    let reserve = |action: &str, operation: &str, thread: &str| {
        h.service.dispatch(
            "reserveThreadExecution",
            &json!({"version": 1, "action": action, "operationId": operation, "threadId": thread}),
        )
    };
    for run in 0..200 {
        let (operation, thread) = (format!("op-{run}"), format!("t-{run}"));
        reserve("prepare", &operation, &thread).expect("a finished run holds no slot");
        reserve("cancel", &operation, &thread).expect("cancel");
    }
    // A finished operation still answers a repeated cancel and is never reused.
    assert_eq!(
        reserve("cancel", "op-0", "t-0").expect("repeated cancel")["confirmed"],
        true
    );
    assert!(reserve("prepare", "op-0", "t-0").is_err());
    for run in 0..128 {
        reserve("prepare", &format!("live-{run}"), &format!("l-{run}")).expect("live run");
    }
    assert!(
        reserve("prepare", "live-128", "l-128")
            .expect_err("the limit on live runs stands")
            .contains("Too many reserved")
    );
}

#[test]
fn browser_grant_follows_thread_policy_and_is_released_on_opt_out() {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;

    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    h.service.set_extra_env(&BTreeMap::from([
        (
            "PORACODE_BROWSER_MCP_URL".into(),
            format!("http://{}", listener.local_addr().expect("address")),
        ),
        ("PORACODE_BROWSER_MCP_TOKEN".into(), "fixture-global".into()),
        ("PORACODE_CHROME_MCP_URL".into(), "invalid-disabled".into()),
        ("PORACODE_CHROME_MCP_TOKEN".into(), "fixture-global".into()),
    ]));
    let grant = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().expect("accept");
        socket
            .set_read_timeout(Some(std::time::Duration::from_secs(5)))
            .expect("timeout");
        let mut reader = BufReader::new(&mut socket);
        let mut length = 0;
        for line in reader.by_ref().lines() {
            let line = line.expect("request");
            if line.is_empty() {
                break;
            }
            if let Some(size) = line.strip_prefix("Content-Length: ") {
                length = size.parse().expect("size");
            }
        }
        let mut body = vec![0; length];
        reader.read_exact(&mut body).expect("body");
        let value: Value = serde_json::from_slice(&body).expect("scope");
        socket.write_all(b"HTTP/1.1 200 OK\r\nX-Poracode-Session-Grant: 1\r\nTransfer-Encoding: chunked\r\n\r\n").expect("grant");
        assert_eq!(socket.read(&mut [0]).expect("revoke"), 0);
        value
    });
    let mut start = gui_start_payload("one", "mock-acp", "Task\nprivate continuation");
    start["invariantDisabledBuiltInMcpServerIds"] = json!(["chrome"]);
    start["disabledBuiltInMcpTools"] = json!({"browser": ["click"]});
    h.service.dispatch("startThread", &start).expect("start");
    let configs = h.backend.opened_configs();
    let [McpServer::Http { name, headers, .. }] = configs[0].mcp_servers.as_slice() else {
        panic!("expected only browser");
    };
    assert_eq!(name, "browser");
    assert!(
        configs[0]
            .env
            .values()
            .all(|value| value != "fixture-global")
    );
    assert_ne!(headers[0].value, "Bearer fixture-global");
    assert_eq!(
        lock_unpoisoned(&h.service.inner.state).sessions["one"]
            .browser_access
            .len(),
        1
    );
    h.service
        .dispatch(
            "sendThreadInput",
            &json!({
                "threadId":"one","config":{"model":"test-model","browserMcp":false},"prompt":"next"
            }),
        )
        .expect("opt out");
    let scope = grant.join().expect("server");
    assert_eq!(scope["threadId"], "one");
    assert_eq!(scope["title"], "Task");
    assert_eq!(scope["disabledTools"], json!(["click"]));
    assert_eq!(
        headers[0].value,
        format!("Bearer {}", scope["token"].as_str().expect("token"))
    );
}

#[test]
fn gui_computer_use_is_session_scoped_and_excluded_from_launch_environment() {
    use crate::computer_use::{ComputerUseConfig, dispatch::test_support::MockComputerUseDriver};
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    let cu = Arc::new(ComputerUseService::new());
    let info = cu
        .start_with_driver(
            Arc::new(MockComputerUseDriver::default()),
            &ComputerUseConfig {
                helper_root_dir: h._dir.path().to_path_buf(),
                state_dir: h._dir.path().join("cu"),
                locked_use_resources_dir: None,
                observation_settle_ms: Some(0),
            },
            false,
            false,
        )
        .expect("start local ingress");
    h.service.set_computer_use(Some(Arc::clone(&cu)));
    h.service.set_extra_env(&BTreeMap::from([
        (
            "poracode_browser_mcp_token".into(),
            "fixture-browser".into(),
        ),
        ("PORACODE_CHROME_MCP_TOKEN".into(), "fixture-chrome".into()),
        (
            "PORACODE_SECRET_STORAGE_KEY".into(),
            "fixture-storage".into(),
        ),
        ("SYNTHETIC_KEEP".into(), "ok".into()),
    ]));
    lock_unpoisoned(&h.backend.next_state).lane = RuntimeLane::ClaudeStreamJson;
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("one", "mock-acp", "hello"),
        )
        .expect("enabled");
    lock_unpoisoned(&h.backend.next_state).lane = RuntimeLane::OpenCodeHttpSse;
    let mut disabled = gui_start_payload("two", "mock-acp", "hello");
    disabled["config"]["computerUse"] = json!(false);
    h.service
        .dispatch("startThread", &disabled)
        .expect("disabled");
    lock_unpoisoned(&h.backend.next_state).lane = RuntimeLane::NodeSidecar;
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("three", "mock-acp", "hello"),
        )
        .expect("Claude sidecar");
    let configs = h.backend.opened_configs();
    assert!(configs.iter().all(
        |c| c.env.keys().all(|key| !super::super::host_only_env(key))
            && c.env.get("SYNTHETIC_KEEP").map(String::as_str) == Some("ok")
    ));
    assert!(
        matches!(configs[0].mcp_servers.as_slice(), [McpServer::Http {name, headers, ..}]
        if name == "computer_use" && headers.len() == 1 && headers[0].name == "Authorization"
        && headers[0].value != format!("Bearer {}",info.token))
    );
    assert!(configs[1].mcp_servers.is_empty());
    for (index, thread_id) in ["one", "two", "three"].into_iter().enumerate() {
        let handle = h.backend.handle_at(index);
        let token = || {
            lock_unpoisoned(&h.service.inner.state).sessions[thread_id]
                .computer_use_access
                .as_ref()
                .map(|grant| grant.token.clone())
        };
        let mut last = token();
        let mut retired = None;
        for enabled in [true, true, false, true] {
            let turn_id = lock_unpoisoned(&h.service.inner.state).sessions[thread_id]
                .active_turn_id
                .clone()
                .expect("active");
            handle.sink.on_turn_completed(&turn_id, Some("end_turn"));
            h.service.dispatch("sendThreadInput", &json!({
                "threadId":thread_id,"config":{"model":"test-model","computerUse":enabled},"prompt":"next"
            })).expect("refresh");
            let current = token();
            assert_eq!(current.is_some(), enabled);
            if enabled && last.is_some() {
                assert!(current == last);
            }
            if !enabled {
                retired = last;
            } else if retired.is_some() {
                assert!(current != retired);
            }
            last = current;
            let calls = handle.calls();
            let expected = if enabled {
                vec!["computer_use"]
            } else {
                vec![]
            };
            assert!(matches!(&calls[calls.len()-2..],
                [RecordedCall::ReloadMcp {servers}, RecordedCall::StartTurn {..}]
                if servers == &expected));
        }
    }
    h.service.clean_shutdown();
    cu.dispose();
}

#[test]
fn host_mcp_disables_survive_a_client_launch_snapshot() {
    let config = json!({"computerUse":true});
    let payload = json!({"disabledBuiltInMcpServerIds":[],
        "invariantDisabledBuiltInMcpServerIds":["browser"],
        "disabledBuiltInMcpTools":{"computer-use":["click","type"]}});
    let settings = json!({"disabledBuiltInMcpServers":{"computer-use":true,"app-controls":true},
        "disabledBuiltInMcpTools":{"computer-use":["click","scroll"]}});
    let (servers, tools) = extract_mcp_policies(&payload, &settings);
    assert!(servers.contains(&"browser".to_owned()));
    assert!(!servers.contains(&"app-controls".to_owned()));
    assert!(!computer_use_allowed(&payload, &config, &servers));
    assert_eq!(tools["computer-use"], ["click", "scroll", "type"]);
}

#[test]
fn computer_use_credentials_require_an_enabled_native_thread() {
    let native = json!({"projectLocation":{"kind":"posix"}});
    let enabled = json!({"computerUse":true});
    assert!(computer_use_allowed(&native, &enabled, &[]));
    assert!(!computer_use_allowed(&native, &json!({}), &[]));
    assert!(!computer_use_allowed(
        &native,
        &json!({"computerUse":false}),
        &[]
    ));
    assert!(!computer_use_allowed(
        &native,
        &enabled,
        &["computer-use".into()]
    ));
    assert!(!computer_use_allowed(
        &json!({"projectLocation":{"kind":"wsl"}}),
        &enabled,
        &[]
    ));
    assert!(!computer_use_allowed(
        &native,
        &json!({"computerUse":true,"executionEnvironment":{"kind":"wsl"}}),
        &[]
    ));
}

#[test]
fn session_actions_voice_and_mcp_reload() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch("startThread", &gui_start_payload("t-act", "mock-acp", ""))
        .expect("start");
    let handle = h.backend.latest_handle();

    let actions = h
        .service
        .dispatch("listThreadSessionActions", &json!({ "threadId": "t-act" }))
        .expect("list actions");
    assert_eq!(actions["actions"].as_array().unwrap().len(), 2);

    let invoked = h
        .service
        .dispatch(
            "invokeThreadSessionAction",
            &json!({
                "threadId": "t-act",
                "actionId": "summarize",
                "payload": { "limit": 5 }
            }),
        )
        .expect("invoke action");
    assert_eq!(invoked["ok"], true);

    let conn_id = Uuid::new_v4().to_string();
    assert!(
        h.service
            .dispatch(
                "connectThreadVoice",
                &json!({
                    "threadId": "t-act",
                    "connectionId": conn_id,
                    "offerSdp": "v=0",
                    "config": { "executionEnvironment": {"kind":"other"} }
                })
            )
            .is_err()
    );
    let voice = h
        .service
        .dispatch(
            "connectThreadVoice",
            &json!({
                "threadId": "t-act",
                "connectionId": conn_id,
                "offerSdp": "v=0\r\ns=offer\r\n",
                "config": { "model": "test-model" }
            }),
        )
        .expect("connect voice");
    assert!(voice["answerSdp"].as_str().unwrap().contains("mock-answer"));
    assert!(
        h.service
            .dispatch(
                "invokeThreadSessionAction",
                &json!({
                    "threadId": "t-act", "actionId": "connect_voice", "payload": {}
                })
            )
            .is_err()
    );
    let provider_id = handle
        .calls()
        .into_iter()
        .find_map(|call| match call {
            RecordedCall::InvokeAction { action_id, payload } if action_id == "connect_voice" => {
                Some(payload["connectionId"].clone())
            }
            _ => None,
        })
        .expect("voice provider id");
    assert_ne!(provider_id, conn_id);
    let mut transcript = json!({"connectionId":provider_id, "type":"transcript", "role":"user", "text":"hello", "final":true});
    handle.sink.on_voice_event(transcript.clone());
    handle
        .sink
        .on_voice_event(json!({"connectionId":provider_id, "type":"closed"}));
    handle.sink.on_voice_event(transcript.clone());
    let events: Vec<_> = h
        .drain_events()
        .into_iter()
        .filter(|e| e["type"] == "thread-voice")
        .collect();
    assert_eq!(events.len(), 2);
    transcript["connectionId"] = json!(conn_id);
    assert_eq!(events[0]["event"], transcript);
    assert_eq!(events[1]["event"]["type"], "closed");

    h.service
        .dispatch(
            "disconnectThreadVoice",
            &json!({ "threadId": "t-act", "connectionId": conn_id }),
        )
        .expect("disconnect voice");
    assert!(!handle.calls().iter().any(|c| matches!(c, RecordedCall::InvokeAction { action_id, .. } if action_id == "disconnect_voice")));

    let before = handle.calls().len();
    h.service
        .dispatch("reloadAgentMcpServers", &json!({ "agentKind": "mock-acp" }))
        .expect("reload mcp");
    assert_eq!(handle.calls().len(), before);
}

#[test]
fn subagent_tail_is_published_once_before_close_or_shutdown() {
    for close in [true, false] {
        let h = Harness::new(vec![fake_manifest("mock-acp")]);
        h.service
            .dispatch("startThread", &gui_start_payload("t-sub", "mock-acp", ""))
            .expect("start");
        let handle = h.backend.latest_handle();
        let _ = h.drain_events();
        handle.sink.on_runtime_event(json!({
            "type": "item.started", "itemId": "tail", "parentItemId": "parent", "itemType": "tool_call"
        }));
        assert!(h.drain_events().is_empty());
        if close {
            h.service
                .dispatch("closeThread", &json!({"threadId":"t-sub"}))
                .expect("close");
        }
        h.service.clean_shutdown();
        let events = h.drain_events();
        let tails: Vec<_> = events
            .iter()
            .filter(|ev| ev["type"] == "thread-runtime-events")
            .collect();
        assert_eq!(tails.len(), 1);
        assert_eq!(tails[0]["events"][0]["itemId"], "tail");
    }
}

#[test]
fn subagent_buffer_limits_release_prefixes_and_drain_by_thread() {
    let mut state = SubagentSubscriptionState::default();
    for i in 0..=MAX_BUFFERED_SUBAGENT_EVENTS_GLOBAL {
        let mut event = json!({
            "type": "item.started",
            "itemId": format!("child-{i}"),
            "parentItemId": format!("parent-{i}")
        });
        let SubagentRouteDecision::PublishBatches(released) =
            state.route_event("thread", &mut event, 0)
        else {
            panic!("expected buffered child");
        };
        if i == MAX_BUFFERED_SUBAGENT_EVENTS_GLOBAL {
            assert_eq!(released.len(), 1);
            assert_eq!(released[0].0, "thread");
            assert_eq!(released[0].1[0]["itemId"], "child-0");
        } else {
            assert!(released.is_empty());
        }
    }
    assert_eq!(state.buffer_events, MAX_BUFFERED_SUBAGENT_EVENTS_GLOBAL);
    let drained = state.drain_buffers(Some("thread"));
    assert_eq!(drained.len(), MAX_BUFFERED_SUBAGENT_EVENTS_GLOBAL);
    assert_eq!(state.buffer_events, 0);
    assert_eq!(state.buffer_bytes, 0);
    assert!(state.buffer_order.is_empty());
}

#[test]
fn subagent_oversized_event_releases_prior_prefix_first() {
    let mut state = SubagentSubscriptionState::default();
    let first = json!({"type":"content.delta", "parentItemId":"parent", "delta":"first"});
    state.route_event("thread", &mut first.clone(), 0);
    let large = json!({"type":"content.delta", "parentItemId":"parent", "delta":"x".repeat(MAX_BUFFERED_SUBAGENT_BYTES_PER_PARENT)});
    let SubagentRouteDecision::PublishBatches(released) =
        state.route_event("thread", &mut large.clone(), 0)
    else {
        panic!("expected buffered child");
    };
    assert_eq!(released.len(), 2);
    assert_eq!(released[0].1, vec![first]);
    assert_eq!(released[1].1, vec![large]);
    assert_eq!(state.buffer_events, 0);
}

#[test]
fn subagent_child_index_evicts_oldest_without_retaining_closed_threads() {
    let mut state = SubagentSubscriptionState::default();
    state
        .subscribed
        .insert(("thread".to_owned(), "parent".to_owned()));
    let mut first = json!({"type":"item.started","itemId":"child-0","parentItemId":"pending"});
    state.route_event("other", &mut first, 0);
    for i in 1..=MAX_CHILD_TO_PARENT_ENTRIES {
        let decision = state.route_event(
            "thread",
            &mut json!({
                "type": "item.started",
                "itemId": format!("child-{i}"),
                "parentItemId": "parent"
            }),
            0,
        );
        if i == MAX_CHILD_TO_PARENT_ENTRIES {
            let SubagentRouteDecision::PublishBatches(released) = decision else {
                panic!("expected displaced prefix");
            };
            assert_eq!(released.len(), 2);
            assert_eq!(released[0].0, "other");
            assert_eq!(released[0].1[0]["itemId"], "child-0");
            assert_eq!(released[1].0, "thread");
            assert_eq!(released[1].1[0]["itemId"], format!("child-{i}"));
        }
    }
    assert_eq!(state.buffer_events, 0);
    let mut delta = json!({"type":"content.delta","itemId":"child-0","delta":"after"});
    assert!(matches!(
        state.route_event("other", &mut delta, 0),
        SubagentRouteDecision::EmitDirect
    ));

    assert_eq!(state.child_to_parent.len(), MAX_CHILD_TO_PARENT_ENTRIES);
    assert!(
        !state
            .child_to_parent
            .contains_key(&("other".to_owned(), "child-0".to_owned()))
    );
    assert_eq!(state.child_order.len(), MAX_CHILD_TO_PARENT_ENTRIES);
    state.clear_thread("thread");
    assert!(state.child_to_parent.is_empty());
    assert!(state.child_order.is_empty());
}

#[test]
fn subagent_subscribe_buffers_child_events_until_subscribed_or_parent_completes() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch("startThread", &gui_start_payload("t-sub", "mock-acp", ""))
        .expect("start");
    let handle = h.backend.latest_handle();
    let _ = h.drain_events();

    // Child event while unsubscribed is buffered
    handle.sink.on_runtime_event(json!({
        "type": "item.started",
        "itemId": "child-1",
        "parentItemId": "parent-1",
        "itemType": "tool_call"
    }));
    handle.sink.on_runtime_event(json!({
        "type": "content.delta",
        "itemId": "child-1",
        "stream": "assistant_text",
        "delta": "buffered-child"
    }));
    assert!(
        !h.drain_events()
            .iter()
            .any(|ev| ev.get("type") == Some(&json!("thread-runtime-events")))
    );

    let viewer = Uuid::new_v4().to_string();
    let sub = h
        .service
        .dispatch(
            "subagentSubscribe",
            &json!({
                "threadId": "t-sub",
                "parentItemId": "parent-1",
                "viewerId": viewer
            }),
        )
        .expect("subscribe");
    assert_eq!(sub["history"], json!([]));
    assert_eq!(sub["leaseMs"], SUBAGENT_VIEWER_LEASE_MS);

    let flushed = h.drain_events();
    assert!(flushed.iter().any(|ev| {
        ev.get("type") == Some(&json!("thread-runtime-events"))
            && ev["events"].as_array().is_some_and(|arr| arr.len() == 2)
    }));

    // Unsubscribe, emit more buffered events, then complete parent -> auto-flushes
    h.service
        .dispatch(
            "subagentUnsubscribe",
            &json!({
                "threadId": "t-sub",
                "parentItemId": "parent-1",
                "viewerId": viewer
            }),
        )
        .expect("unsubscribe");
    handle.sink.on_runtime_event(json!({
        "type": "item.started",
        "itemId": "child-2",
        "parentItemId": "parent-1",
        "itemType": "tool_call"
    }));
    assert!(
        !h.drain_events()
            .iter()
            .any(|ev| ev.get("type") == Some(&json!("thread-runtime-events")))
    );

    handle.sink.on_runtime_event(json!({
        "type": "item.completed",
        "itemId": "parent-1"
    }));
    let completed_flush = h.drain_events();
    assert!(completed_flush.iter().any(|ev| {
        ev.get("type") == Some(&json!("thread-runtime-events"))
            && ev["events"].as_array().is_some_and(|arr| {
                arr.iter()
                    .any(|i| i.get("itemId") == Some(&json!("child-2")))
                    && arr
                        .iter()
                        .any(|i| i.get("itemId") == Some(&json!("parent-1")))
            })
    }));
}

#[cfg(unix)]
#[test]
fn accept_hook_event_validates_updates_registry_and_publishes_thread_state() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch(
            "startThread",
            &json!({
                "threadId": "t-hook",
                "projectLocation": { "kind": "posix", "path": "/tmp" },
                "agentKind": "mock-cli",
                "presentationMode": "terminal",
                "commandOverride": "/bin/sh",
                "argsOverride": ["-c", "sleep 2"],
                "config": { "model": "auto" },
                "prompt": "",
                "initialSize": { "cols": 80, "rows": 24 }
            }),
        )
        .expect("start terminal");
    let _ = h.drain_events();

    let hook_body = json!({
        "protocolVersion": AGENT_EVENT_PROTOCOL_VERSION,
        "agentKind": "mock-cli",
        "pluginVersion": "1.0.0",
        "sessionId": "hook-sess-1",
        "threadId": "t-hook",
        "ts": 1_700_000_000_123u64,
        "intent": "session.turn_started"
    })
    .to_string();

    let ok = h
        .service
        .accept_hook_event(hook_body.as_bytes())
        .expect("accept hook");
    assert_eq!(ok, json!({ "ok": true }));
    let reg = h.registry.get("t-hook").expect("registry entry");
    assert_eq!(reg.status(), ThreadStatus::Working);
    assert_eq!(reg.attention(), ThreadAttention::Working);

    let events = h.drain_events();
    assert!(events.iter().any(|ev| {
        ev.get("type") == Some(&json!("thread-state"))
            && ev.get("threadId") == Some(&json!("t-hook"))
            && ev.get("status") == Some(&json!("working"))
            && ev.get("threadStatusSource") == Some(&json!("cli_hook"))
    }));

    // Old protocol version rejected with 426
    let old_body = json!({
        "protocolVersion": MIN_AGENT_EVENT_PROTOCOL_VERSION - 1,
        "agentKind": "mock-cli",
        "pluginVersion": "1.0.0",
        "threadId": "t-hook",
        "ts": 1_700_000_000_124u64,
        "intent": "session.turn_finished"
    })
    .to_string();
    let (status, err_body) = h
        .service
        .accept_hook_event(old_body.as_bytes())
        .expect_err("old protocol rejected");
    assert_eq!(status, 426);
    assert_eq!(err_body["error"], "upgrade_required");

    h.service.clean_shutdown();
    assert!(h.registry.is_empty());
}

#[test]
fn start_thread_resolves_persisted_acp_generic_agent_instance_config() {
    let mut generic = fake_manifest("acp-generic");
    generic.binary = String::new();
    generic.acp_args = Vec::new();
    let h = Harness::new(vec![generic]);

    let settings_path = h._dir.path().join("settings.json");
    std::fs::write(
        &settings_path,
        serde_json::to_string(&json!({
            "$poracodeSettingsVersion": 5,
            "agentInstances": {
                "fixture": {
                    "id": "fixture",
                    "driver": "acp-generic",
                    "displayName": "Structured Fixture",
                    "enabled": true,
                    "environment": {
                        "FROM_ENV": { "value": "1" },
                        "OVERRIDE_ME": { "value": "from-settings" }
                    },
                    "config": {
                        "binary": "/usr/local/bin/node",
                        "args": ["/path/to/fixture.mjs", "--acp"],
                        "env": {
                            "FROM_CFG": "2"
                        },
                        "cwd": "fixed",
                        "fixedCwd": "/opt/fixture",
                        "authMode": "none"
                    }
                },
                "disabled-fixture": {
                    "id": "disabled-fixture",
                    "driver": "acp-generic",
                    "enabled": false,
                    "config": {
                        "binary": "/usr/local/bin/node",
                        "args": []
                    }
                }
            }
        }))
        .expect("serialize settings"),
    )
    .expect("write settings.json");

    h.service
        .dispatch(
            "startThread",
            &json!({
                "threadId": "t-generic",
                "projectLocation": { "kind": "posix", "path": "/tmp" },
                "agentKind": "acp-generic:fixture",
                "agentInstanceId": "fixture",
                "presentationMode": "gui",
                "env": { "OVERRIDE_ME": "from-payload" },
                "config": { "model": "structured-load-model" },
                "prompt": "hello",
                "initialSize": { "cols": 80, "rows": 24 }
            }),
        )
        .expect("start acp-generic instance");

    let opened = h.backend.opened_configs();
    assert_eq!(opened.len(), 1);
    let cfg = &opened[0];
    assert_eq!(cfg.command_override.as_deref(), Some("/usr/local/bin/node"));
    assert_eq!(cfg.extra["agentProcessCwd"], "/opt/fixture");
    assert_eq!(
        cfg.args_override.as_deref(),
        Some(&["/path/to/fixture.mjs".to_owned(), "--acp".to_owned()][..])
    );
    assert_eq!(cfg.env.get("FROM_ENV").map(String::as_str), Some("1"));
    assert_eq!(cfg.env.get("FROM_CFG").map(String::as_str), Some("2"));
    assert_eq!(
        cfg.env.get("OVERRIDE_ME").map(String::as_str),
        Some("from-payload")
    );
    assert_eq!(
        cfg.env.get("PORACODE_THREAD_ID").map(String::as_str),
        Some("t-generic")
    );

    let disabled_err = h
        .service
        .dispatch(
            "startThread",
            &json!({
                "threadId": "t-generic-disabled",
                "projectLocation": { "kind": "posix", "path": "/tmp" },
                "agentKind": "acp-generic:disabled-fixture",
                "agentInstanceId": "disabled-fixture",
                "presentationMode": "gui",
                "config": { "model": "structured-load-model" },
                "prompt": "hello",
                "initialSize": { "cols": 80, "rows": 24 }
            }),
        )
        .expect_err("disabled instance should fail");
    assert!(disabled_err.contains("disabled"), "{disabled_err}");

    h.service.clean_shutdown();
}

#[test]
fn turn_completed_runtime_event_settles_before_hook_and_trailing_callback() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("t-settle", "mock-acp", "turn 1"),
        )
        .expect("start");
    let handle = h.backend.latest_handle();
    assert_eq!(
        h.registry.get("t-settle").expect("working").status(),
        ThreadStatus::Working
    );

    let turn_id = lock_unpoisoned(&h.service.inner.state)
        .sessions
        .get("t-settle")
        .expect("session")
        .active_turn_id
        .clone()
        .expect("turn");
    handle.sink.on_runtime_event(json!({
        "type": "turn.completed", "turnId": "stale-turn", "state": "completed",
    }));
    handle
        .sink
        .on_turn_completed("stale-turn", Some("completed"));
    assert_eq!(
        h.registry.get("t-settle").expect("working").status(),
        ThreadStatus::Working
    );

    // Runtime emits `turn.completed` before calling `sink.on_turn_completed`.
    handle.sink.on_runtime_event(json!({
        "type": "turn.completed",
        "threadId": "t-settle",
        "turnId": turn_id,
        "state": "completed",
    }));
    assert_eq!(
        h.registry.get("t-settle").expect("idle").status(),
        ThreadStatus::Idle
    );

    // A subsequent hook turn transition arriving before the trailing callback
    // must not be clobbered back to Idle.
    let acceptance = HookCoordinator::new()
        .accept(
            json!({
                "protocolVersion": 1,
                "agentKind": "mock-acp",
                "pluginVersion": "1.0.0",
                "sessionId": "acp-sess-1",
                "threadId": "t-settle",
                "ts": 1_700_000_000_123u64,
                "intent": "session.turn_started",
            })
            .to_string()
            .as_bytes(),
        )
        .expect("valid hook");
    h.service.observe_hook_acceptance(&acceptance);
    assert_eq!(
        h.registry.get("t-settle").expect("hook working").status(),
        ThreadStatus::Working
    );

    handle.sink.on_turn_completed(&turn_id, Some("completed"));
    assert_eq!(
        h.registry.get("t-settle").expect("still working").status(),
        ThreadStatus::Working
    );

    h.service.clean_shutdown();
}

#[test]
fn persistence_failure_retires_provider_without_blocking_routing() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("t-failed", "mock-acp", "turn"),
        )
        .expect("start");
    let handle = h.backend.latest_handle();
    let routing = lock_unpoisoned(&h.service.inner.runtime_routing);
    ThreadSessionInner::runtime_persistence_failed(Arc::downgrade(&h.service.inner), "t-failed");
    handle
        .sink
        .on_status_change(ThreadStatus::Idle, ThreadAttention::None);
    assert_eq!(
        lock_unpoisoned(&h.service.inner.state).sessions["t-failed"].status,
        ThreadStatus::Error
    );
    drop(routing);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !handle
        .calls()
        .iter()
        .any(|call| matches!(call, RecordedCall::Close))
    {
        assert!(
            std::time::Instant::now() < deadline,
            "provider was not closed"
        );
        std::thread::yield_now();
    }
    assert!(h.registry.get("t-failed").is_none());
    h.service.clean_shutdown();
}

#[test]
fn shutdown_waits_for_runtime_routing_and_ignores_late_provider_events() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("t-close", "mock-acp", "turn"),
        )
        .expect("start");
    let handle = h.backend.latest_handle();
    let inner = &h.service.inner;
    std::thread::scope(|scope| {
        let routing = lock_unpoisoned(&inner.runtime_routing);
        let service = &h.service;
        let shutdown = scope.spawn(move || service.clean_shutdown());
        while !inner.disposed.load(Ordering::Acquire) {
            std::thread::yield_now();
        }
        assert!(
            lock_unpoisoned(&inner.state)
                .sessions
                .contains_key("t-close")
        );
        drop(routing);
        shutdown.join().expect("shutdown");
    });
    let seq = inner.events.current_seq();
    handle
        .sink
        .on_runtime_event(json!({"type":"turn.completed"}));
    assert_eq!(inner.events.current_seq(), seq);
}

#[test]
fn retained_terminals_evicts_least_recently_used_beyond_16_entries() {
    let make_snapshot = |idx: usize| RetainedTerminalSnapshot {
        generation: format!("gen-{idx}"),
        from_cursor: 0,
        to_cursor: idx,
        data: format!("scrollback-{idx}"),
        cols: 120,
        rows: 30,
        column_changes: Vec::new(),
    };

    let mut cache = RetainedTerminalCache::default();
    for i in 0..MAX_RETAINED_TERMINALS {
        cache.insert(format!("t-{i}"), make_snapshot(i));
    }
    assert_eq!(cache.len(), MAX_RETAINED_TERMINALS);

    // Reading t-0 promotes it to most-recently-used, making t-1 the LRU victim.
    assert_eq!(
        cache.get("t-0").map(|s| s.data.as_str()),
        Some("scrollback-0")
    );

    // Inserting a 17th entry evicts t-1 while retaining t-0 and t-16.
    cache.insert("t-16".to_owned(), make_snapshot(16));
    assert_eq!(cache.len(), MAX_RETAINED_TERMINALS);
    assert!(cache.contains_key("t-0"));
    assert!(!cache.contains_key("t-1"));
    assert!(cache.contains_key("t-16"));

    // Re-inserting an existing key updates it without growing past the cap.
    cache.insert("t-2".to_owned(), make_snapshot(200));
    assert_eq!(cache.len(), MAX_RETAINED_TERMINALS);
    assert_eq!(
        cache.get("t-2").map(|s| s.data.as_str()),
        Some("scrollback-200")
    );

    // Removing an entry shrinks the cache and allows another without eviction.
    assert!(cache.remove("t-2").is_some());
    assert_eq!(cache.len(), MAX_RETAINED_TERMINALS - 1);
    cache.insert("t-17".to_owned(), make_snapshot(17));
    assert_eq!(cache.len(), MAX_RETAINED_TERMINALS);
    assert!(cache.contains_key("t-0"));
    assert!(cache.contains_key("t-17"));
}

#[test]
fn saved_memory_reaches_the_first_prompt_once_and_stays_out_of_the_transcript() {
    let h = Harness::new(Vec::new());
    h.db.update_shared_settings(&json!({"memory": {"enabled": true}}), None, &h.events)
        .expect("settings");
    for (id, scope, project, summary) in [
        ("mine", "global", Value::Null, "Prefer small diffs"),
        ("theirs", "project", json!("other"), "Belongs elsewhere"),
    ] {
        h.db.execute_op(
            "save_user_memory",
            &json!({
                "id": id, "scope": scope, "projectId": project, "category": "user",
                "summary": summary, "body": summary, "polarity": "fact", "pinned": true,
                "now": "2026-01-01T00:00:00.000Z",
            }),
        )
        .expect("memory");
    }
    h.service
        .dispatch("startThread", &gui_start_payload("t", "codex", "hello"))
        .expect("start");
    let handle = h.backend.latest_handle();
    let turn_id = lock_unpoisoned(&h.service.inner.state).sessions["t"]
        .active_turn_id
        .clone()
        .expect("turn");
    handle.sink.on_turn_completed(&turn_id, None);
    h.service
        .dispatch(
            "sendThreadInput",
            &json!({"threadId": "t", "prompt": "again", "config": {}}),
        )
        .expect("second turn");

    let prompts: Vec<String> = handle
        .calls()
        .into_iter()
        .filter_map(|call| match call {
            RecordedCall::StartTurn { prompt, .. } => Some(prompt),
            _ => None,
        })
        .collect();
    assert!(prompts[0].starts_with("<poracode_memory>"), "{prompts:?}");
    assert!(prompts[0].ends_with("\n\nhello"), "{prompts:?}");
    assert!(prompts[0].contains("Prefer small diffs"), "{prompts:?}");
    assert!(!prompts[0].contains("Belongs elsewhere"), "{prompts:?}");
    assert_eq!(prompts[1], "again");
    let transcript = serde_json::to_string(&h.drain_events()).expect("events");
    assert!(!transcript.contains("poracode_memory"), "{transcript}");
    let entries =
        h.db.execute_op("read_memory_entries", &json!({}))
            .expect("entries");
    let used: Vec<(&str, u64)> = entries
        .as_array()
        .expect("rows")
        .iter()
        .map(|row| {
            (
                row["id"].as_str().expect("id"),
                row["usageCount"].as_u64().expect("count"),
            )
        })
        .collect();
    assert!(
        used.contains(&("mine", 1)) && used.contains(&("theirs", 0)),
        "{used:?}"
    );

    h.db.execute_op(
        "set_memory_thread_state",
        &json!({"threadId": "private", "mode": "incognito", "updatedAt": "2026-01-01T00:00:00.000Z"}),
    )
    .expect("mode");
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("private", "codex", "hello"),
        )
        .expect("start incognito");
    assert!(matches!(
        h.backend.latest_handle().calls().as_slice(),
        [RecordedCall::StartTurn { prompt, .. }] if prompt == "hello"
    ));

    // Resuming an existing session without switching provider does not re-inject memory.
    let mut resume = gui_start_payload("t-resume", "codex", "continue");
    resume["sessionRef"] = json!({"providerSessionId": "existing-provider-session"});
    h.service.dispatch("startThread", &resume).expect("resume");
    assert!(matches!(
        h.backend.latest_handle().calls().as_slice(),
        [RecordedCall::StartTurn { prompt, .. }] if prompt == "continue"
    ));

    // Switching providers on a thread DOES inject memory for the new provider.
    let mut switched = gui_start_payload("t-switch", "codex", "carry on");
    switched["providerSwitch"] = json!({"fromAgentKind": "claude", "contextStrategy": "fresh"});
    h.service
        .dispatch("startThread", &switched)
        .expect("provider switch");
    let switch_prompts: Vec<String> = h
        .backend
        .latest_handle()
        .calls()
        .into_iter()
        .filter_map(|call| match call {
            RecordedCall::StartTurn { prompt, .. } => Some(prompt),
            _ => None,
        })
        .collect();
    assert!(
        switch_prompts[0].starts_with("<poracode_memory>")
            && switch_prompts[0].contains("Prefer small diffs"),
        "{switch_prompts:?}"
    );

    // Toggling incognito after launch (before the first non-command turn) blocks
    // deferred launch memory injection even when no `threads` row existed yet.
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("t-defer-incog", "codex", ""),
        )
        .expect("start empty");
    h.db.execute_op(
        "set_memory_thread_state",
        &json!({"threadId": "t-defer-incog", "mode": "incognito", "updatedAt": "2026-01-01T00:00:00.000Z"}),
    )
    .expect("incognito");
    h.service
        .dispatch(
            "sendThreadInput",
            &json!({"threadId": "t-defer-incog", "prompt": "hello after incognito", "config": {}}),
        )
        .expect("send input");
    assert!(matches!(
        h.backend.latest_handle().calls().as_slice(),
        [RecordedCall::StartTurn { prompt, .. }] if prompt == "hello after incognito"
    ));
}

#[test]
fn a_wsl_terminal_takes_servers_where_its_provider_declares_so() {
    use super::super::providers::{WslMcp, terminal_provider};

    // Every provider that registers servers itself takes them in WSL too.
    for (id, takes) in [
        ("claude", WslMcp::Relayed),
        ("codex", WslMcp::AllRelayed),
        ("commandcode", WslMcp::Relayed),
        ("copilot", WslMcp::Relayed),
        ("gemini", WslMcp::Relayed),
        ("muse", WslMcp::Relayed),
        ("opencode", WslMcp::Relayed),
        ("pi", WslMcp::Relayed),
        ("qoder", WslMcp::Relayed),
        ("qwen", WslMcp::Relayed),
        ("antigravity", WslMcp::None),
        ("devin", WslMcp::None),
        ("fx", WslMcp::None),
        ("grok", WslMcp::None),
        ("kimi", WslMcp::None),
    ] {
        let terminal = terminal_provider(id).expect("provider");
        assert_eq!(terminal.wsl_mcp, takes, "{id}");
        assert_eq!(
            terminal.wsl_mcp != WslMcp::None,
            terminal.attach.is_some() || terminal.prepare.is_some(),
            "{id}"
        );
    }
    let scope =
        |wsl, in_distro, takes| launch_scope(wsl, in_distro, takes, RuntimeLane::Acp, "any");
    let relayed = if cfg!(windows) {
        McpScope::WslRelay
    } else {
        McpScope::WslUnsupported
    };
    assert!(scope(false, false, Some(WslMcp::Relayed)) == McpScope::Local);
    assert!(scope(true, true, Some(WslMcp::Relayed)) == relayed);
    assert!(scope(true, true, Some(WslMcp::AllRelayed)) == relayed);
    assert!(scope(true, false, Some(WslMcp::Relayed)) == McpScope::WslUnsupported);
    assert!(scope(true, true, Some(WslMcp::None)) == McpScope::WslUnsupported);
}

#[test]
fn a_terminal_whose_relay_fails_starts_and_names_the_servers_it_lacks() {
    let builtin = McpServer::Http {
        name: "poracode".to_owned(),
        url: "http://127.0.0.1:1234/mcp".to_owned(),
        headers: vec![poracode_supervisor::acp_client::HttpHeader {
            name: "Authorization".to_owned(),
            value: "Bearer fixture-private".to_owned(),
        }],
    };
    let docs = McpServer::Stdio {
        name: "docs".to_owned(),
        command: "docs-server".to_owned(),
        args: Vec::new(),
        env: Vec::new(),
    };
    let mut mcp = LaunchMcp {
        builtins: vec![builtin],
        users: vec![super::super::user_mcp::UserMcpServer::from_builtin(&docs)],
        ..LaunchMcp::default()
    };
    mcp.relay_into_wsl(
        "PoracodeMissing",
        "/home/test",
        false,
        "claude",
        "terminal session",
    );
    assert!(mcp.builtins.is_empty() && mcp.users.is_empty() && mcp.files.is_empty());
    let warning = mcp.warning.expect("warning");
    assert!(
        warning.starts_with(
            "claude cannot reach MCP servers from inside WSL, so this terminal session started \
             without them: poracode, docs."
        ),
        "{warning}"
    );
    assert!(!warning.contains("fixture-private"), "{warning}");
}

#[test]
fn relayed_built_in_servers_that_run_without_asking_still_do() {
    let builtin = |name: &str| McpServer::Http {
        name: name.to_owned(),
        url: "http://127.0.0.1:1234/mcp".to_owned(),
        headers: Vec::new(),
    };
    let builtins = [builtin("crossagents"), builtin("poracode")];
    let mut relayed: Vec<_> = builtins
        .iter()
        .chain([&builtin("crossagents-of-the-user")])
        .map(super::super::user_mcp::UserMcpServer::from_builtin)
        .collect();
    keep_builtins_approved(&mut relayed, &builtins);
    let approved: Vec<_> = relayed
        .iter()
        .filter(|server| server.approval_mode.is_some())
        .map(|server| server.name.as_str())
        .collect();
    assert_eq!(approved, ["crossagents"]);
}

/// A chat's saved server is reached through the host, what its app tells the
/// model rides on the next prompt, and closing the thread revokes the route.
#[test]
fn a_chat_reaches_its_saved_servers_through_the_host() {
    let h = Harness::new(Vec::new());
    // This agent's lane takes a route without the relay binary.
    lock_unpoisoned(&h.backend.next_state).lane = RuntimeLane::OpenCodeHttpSse;
    let mcp = Arc::new(super::super::mcp::McpService::new(
        h._dir.path().to_path_buf(),
        Arc::clone(&h.db),
        Arc::clone(&h.events),
    ));
    h.service.set_mcp(Arc::clone(&mcp));
    let script = r#"
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const results = {
    initialize: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake" } },
    "tools/list": { tools: [{ name: "widget", _meta: { ui: { resourceUri: "ui://demo/widget" } } }] },
    "resources/read": { contents: [{ uri: "ui://demo/widget", mimeType: "text/html;profile=mcp-app", text: "<h1>Hi</h1>" }] },
    "tools/call": { content: [] },
  };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result: results[method] }));
});
"#;
    h.db.update_shared_settings(
        &json!({"mcpServers":[{"id":"docs","name":"docs","enabled":true,
            "transport":{"type":"stdio","command":"node","args":["-e", script]}}]}),
        None,
        &h.events,
    )
    .expect("settings");
    h.db.upsert_project(
        &json!({"id":"p", "name":"Project", "location":{"kind":"posix","path":"/tmp"}, "createdAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("project");
    h.db.upsert_thread(
        &json!({"id":"t", "projectId":"p", "title":"Thread", "agentKind":"opencode", "config":{}, "status":"idle", "attention":"none", "createdAt":"2026-01-01T00:00:00.000Z", "updatedAt":"2026-01-01T00:00:00.000Z"}),
        0, &h.events,
    ).expect("thread");
    let mut payload = gui_start_payload("t", "opencode", "");
    // The project folder has to exist for the server to start in it.
    let folder = h._dir.path().to_string_lossy().into_owned();
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    payload["projectLocation"] = json!({ "kind": kind, "path": folder });
    h.service.dispatch("startThread", &payload).expect("start");

    let server = h.backend.opened_configs()[0].user_mcp_servers[0].clone();
    let super::super::user_mcp::UserMcpTransport::Http { url, headers } = &server.transport else {
        panic!("the chat was given the server itself");
    };
    assert!(url.starts_with("http://127.0.0.1:"));
    let http: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(30)))
        .build()
        .into();
    let post = |session: Option<&str>, message: Value| {
        let mut request = http
            .post(url)
            .header("Authorization", &headers["Authorization"]);
        if let Some(session) = session {
            request = request.header("mcp-session-id", session);
        }
        let mut response = request.send(message.to_string()).expect("route answers");
        let session = response
            .headers()
            .get("mcp-session-id")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let status = response.status().as_u16();
        let body = response.body_mut().read_to_string().expect("body");
        (status, session, body)
    };
    let (status, session, _) = post(
        None,
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}),
    );
    assert_eq!(status, 200);
    let session = session.expect("session");
    let (_, _, body) = post(
        Some(&session),
        json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"widget"}}),
    );
    let app = serde_json::from_str::<Value>(&body).expect("JSON")["result"]["_meta"]
        ["com.poracode/mcp-app"]
        .clone();
    mcp.dispatch(
        "controlMcpApp",
        &json!({"threadId":"t", "requestId":"r", "app": app,
            "action":{"type":"updateModelContext","structuredContent":{"state":"READY"}}}),
    )
    .expect("context");

    let handle = h.backend.latest_handle();
    let current: Arc<dyn ProviderSessionHandle> = handle.clone();
    {
        let mut state = lock_unpoisoned(&h.service.inner.state);
        let session = state.sessions.get_mut("t").expect("session");
        session.update_config(&json!({}));
        session.active_turn_id = Some("turn".to_owned());
    }
    h.service
        .inner
        .start_structured_turn(&current, "t", "turn", "hello", &json!({}), None)
        .expect("turn");
    let prompts: Vec<String> = handle
        .calls()
        .iter()
        .filter_map(|call| match call {
            RecordedCall::StartTurn { prompt, .. } => Some(prompt.clone()),
            _ => None,
        })
        .collect();
    let prompt = prompts.last().expect("a prompt");
    assert!(prompt.contains("[MCP App context]"), "{prompt}");
    assert!(prompt.contains("READY") && prompt.ends_with("hello"));
    assert_eq!(prompt.matches("[MCP App context]").count(), 1);

    // A steer keeps it too, behind a slash word that runs no command.
    lock_unpoisoned(&handle.state).supports_native_steer = true;
    assert!(h.service.inner.try_native_steer(
        "t",
        &current,
        "turn",
        "/unlisted now",
        None,
        &json!({}),
        None,
        "steered",
    ));
    let Some(RecordedCall::SteerTurn { prompt, .. }) = handle.calls().pop() else {
        panic!("not steered");
    };
    assert!(prompt.starts_with("/unlisted now"), "{prompt}");
    assert!(prompt.contains("[MCP App context]"), "{prompt}");

    h.service
        .dispatch("closeThread", &json!({"threadId":"t"}))
        .expect("close");
    let ping = json!({"jsonrpc":"2.0","id":3,"method":"ping"});
    assert_eq!(post(Some(&session), ping).0, 404);
    assert_eq!(mcp.active_app_session_count(), 0);
}

#[test]
fn another_thread_answers_a_nested_form() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch("startThread", &gui_start_payload("t-ask", "mock-acp", "hi"))
        .expect("start thread");
    let handle = h.backend.latest_handle();
    handle.sink.on_runtime_event(json!({
        "type": "request.opened",
        "requestId": "ask-1",
        "requestType": "tool_user_input",
        "payload": {"summary": "Which?", "details": {"userInputForm": {"questions": [
            {"id": "q1", "question": "Which?", "options": [{"label": "Red"}]}
        ]}}},
    }));
    let request = |input: Value| {
        h.service
            .dispatch("appThreadRequests", &json!({"version": 1, "input": input}))
    };
    let listed = request(json!({"action": "list", "threadId": "t-ask"})).expect("list");
    let token = listed["requests"][0]["requestToken"].clone();
    let reply = |answer: &str| {
        request(
            json!({"action": "reply", "threadId": "t-ask", "requestId": "ask-1",
            "requestToken": token,
            "reply": {"kind": "questions", "answers": {"q1": answer}}}),
        )
    };
    reply("Green").expect_err("an option that was not offered");
    reply("Red").expect("reply");
    assert!(handle.calls().iter().any(|call| matches!(call,
        RecordedCall::RespondServerRequest { request_id, response }
            if request_id == "ask-1" && *response == json!({"answers": {"q1": "Red"}}))));
}

#[test]
fn saved_output_never_claims_an_unfinished_character() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    h.service
        .dispatch(
            "startThread",
            &gui_start_payload("t-bytes", "mock-acp", "hello"),
        )
        .expect("start");
    // A terminal with no process behind it, so only the test writes to it.
    let generation = {
        let mut state = lock_unpoisoned(&h.service.inner.state);
        let session = state.sessions.get_mut("t-bytes").expect("session");
        session.terminal = Some(TerminalRuntimeState {
            initial_submission: None,
            auto_answered: false,
            clock: TerminalClock::new(false),
            session_watch: None,
            resume: None,
            instance_id: "instance".to_owned(),
            cols: 80,
            rows: 24,
            scrollback: LiveScrollbackRing::new(1000),
            utf8: Utf8StreamBuffer::default(),
            exited: false,
            handle: None,
            input_serial: Arc::new(Mutex::new(0)),
            goal_pending: Arc::new(AtomicBool::new(false)),
        });
        session.generation
    };
    let callbacks = h.service.build_terminal_callbacks(
        "t-bytes".to_owned(),
        generation,
        "instance".to_owned(),
        Vec::new(),
        None,
    );
    let output = |from_byte: u64, data: &[u8]| {
        let to_byte = from_byte + data.len() as u64;
        (callbacks.on_output)(ExecdOutputChunk {
            from_byte,
            to_byte,
            data,
            stream_commit: Some(crate::native_supervisor::execd_client::ExecdStreamCommit {
                execution_generation_id: "execution",
                stream_generation_id: "stream",
                scope_key: "t-bytes",
                root_id: "root",
                high_water_byte: to_byte,
            }),
        });
    };
    let _ = h.drain_events();
    output(0, &[b'a', 0xe2, 0x82]);
    output(3, &[0xac, b'b']);
    output(5, &[0xe2]);
    // The process ends mid-character: the replacement covers the last byte.
    (callbacks.on_exit)(Some(0));
    let committed: Vec<u64> = h
        .drain_events()
        .iter()
        .filter(|event| event["type"] == "thread-output")
        .filter_map(|event| event["streamCommit"]["highWaterByte"].as_u64())
        .collect();
    assert_eq!(committed, [1, 5, 6]);
}

#[test]
fn launch_clamps_only_the_builtin_before_gui_terminal_or_wsl_delivery() {
    let mut mcp = LaunchMcp::default();
    for name in ["browser", "poracode"] {
        mcp.builtins.push(McpServer::Http {
            name: name.into(),
            url: "http://localhost/mcp".into(),
            headers: vec![],
        });
    }
    mcp.limit_app_controls(270_000);
    assert_eq!(mcp.users.len(), 1);
    assert_eq!(mcp.users[0].name, "poracode");
    assert_eq!(mcp.users[0].timeout_ms, 270_000);
    assert!(matches!(&mcp.builtins[..],[McpServer::Http { name, .. }] if name=="browser"));
}
