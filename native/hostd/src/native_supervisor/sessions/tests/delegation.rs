use super::*;
use crate::native_supervisor::providers::child_access::Access;
use crate::native_supervisor::sessions::child_launch::{ChildLaunch, ChildRequest, ParentThread};
use std::sync::atomic::AtomicBool;

fn parent(provider: &str, config: Value, location: Value) -> ParentThread {
    ParentThread {
        thread_id: "lead".into(),
        agent_kind: provider.into(),
        provider_id: provider.into(),
        terminal: false,
        config,
        cwd: location["path"]
            .as_str()
            .or_else(|| location["linuxPath"].as_str())
            .unwrap_or_default()
            .into(),
        location,
        revoked: Arc::new(AtomicBool::new(false)),
        disabled_servers: Vec::new(),
        disabled_tools: Default::default(),
    }
}

fn child(h: &Harness, parent: &ParentThread, provider: &str) -> Result<ChildLaunch, String> {
    h.service.child_launch(
        parent,
        "child",
        &ChildRequest {
            provider,
            model: "picked",
            effort: Some("high"),
            fast: None,
            context_size: None,
            runtime_variant: None,
            title: None,
            resume: None,
        },
    )
}

fn full_codex() -> Value {
    json!({"approvalPolicy":"never","sandboxMode":"danger-full-access","crossagentMcp":true})
}

#[test]
fn a_child_opens_in_the_parents_folder_and_cannot_delegate_further() {
    let h = Harness::new(Vec::new());
    let location = json!({"kind":"posix","path":"/work/tree"});
    let launch = child(
        &h,
        &parent("codex", full_codex(), location.clone()),
        "claude",
    )
    .expect("full parent may use another provider");
    assert_eq!(launch.access, Access::Full);
    assert_eq!(launch.config.provider_id, "claude");
    assert_eq!(launch.config.thread_id, "child");
    assert_eq!(launch.config.cwd, "/work/tree");
    assert_eq!(launch.config.model.as_deref(), Some("picked"));
    assert_eq!(launch.config.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(launch.config.extra["projectLocation"], location);
    assert_eq!(launch.config.env["PORACODE_THREAD_ID"], "child");
    assert_eq!(launch.turn["approvalPolicy"], "bypassPermissions");
    assert!(launch.turn.get("crossagentMcp").is_none());
    assert!(launch.config.mcp_servers.is_empty());
    assert!(launch.config.user_mcp_servers.is_empty());
}

#[test]
fn an_agent_in_a_worktree_knows_the_main_checkout() {
    let h = Harness::new(Vec::new());
    let dir = TempDir::new().unwrap();
    std::fs::write(
        dir.path().join(".git"),
        "gitdir: /src/acme-workspace/.git/worktrees/fix\n",
    )
    .unwrap();
    let env = |path: &str| {
        let location = json!({ "kind": "posix", "path": path });
        let launch = child(&h, &parent("codex", full_codex(), location), "claude").unwrap();
        launch.config.env.get("PORACODE_PROJECT_ROOT").cloned()
    };
    let worktree = dir.path().to_str().unwrap();
    assert_eq!(env(worktree).as_deref(), Some("/src/acme-workspace"));
    assert_eq!(env("/src/acme-workspace"), None);
}

#[test]
fn a_plan_parent_only_gets_children_that_can_be_held_read_only() {
    let h = Harness::new(Vec::new());
    let lead = parent(
        "claude",
        json!({"approvalPolicy":"bypassPermissions","mode":"plan"}),
        json!({"kind":"posix","path":"/tmp"}),
    );
    let launch = child(&h, &lead, "codex").expect("codex has a read-only sandbox");
    assert_eq!(launch.access, Access::ReadOnly);
    assert_eq!(launch.config.sandbox_mode.as_deref(), Some("read-only"));
    assert_eq!(launch.turn["approvalsReviewer"], "user");
    let refused = child(&h, &lead, "pi").err().expect("pi never asks");
    assert!(refused.contains("cannot be limited"), "{refused}");
}

#[test]
fn a_terminal_parent_gets_read_only_children_whatever_it_launched_with() {
    let h = Harness::new(Vec::new());
    let mut lead = parent("codex", full_codex(), json!({"kind":"posix","path":"/tmp"}));
    lead.terminal = true;
    let launch = child(&h, &lead, "codex").expect("read-only child");
    assert_eq!(launch.access, Access::ReadOnly);
    assert_eq!(launch.config.sandbox_mode.as_deref(), Some("read-only"));
}

#[test]
fn a_child_of_a_wsl_project_stays_in_its_distribution() {
    let h = Harness::new(Vec::new());
    let location = json!({"kind":"wsl","distro":"Ubuntu","linuxPath":"/home/u/repo"});
    let launch = child(
        &h,
        &parent("codex", full_codex(), location.clone()),
        "codex",
    )
    .expect("child");
    assert_eq!(launch.config.extra["projectLocation"], location);
    assert_eq!(launch.config.cwd, "/home/u/repo");
}

#[test]
fn a_profile_child_opens_with_the_profiles_environment() {
    let h = Harness::new(Vec::new());
    let home = h._dir.path().join("account");
    h.db.update_shared_settings(
        &json!({"agentInstances":{"work":{"driver":"claude","config":{"configDir":home},
            "environment":{"PROFILE_MARK":{"value":"work"}}}}}),
        None,
        &h.events,
    )
    .expect("settings");
    let lead = parent("codex", full_codex(), json!({"kind":"posix","path":"/tmp"}));
    let launch = child(&h, &lead, "claude:work").expect("profile child");
    assert_eq!(launch.config.provider_id, "claude");
    assert_eq!(launch.config.env["PROFILE_MARK"], "work");
    assert_eq!(launch.config.extra["agentInstanceId"], "work");
    assert!(child(&h, &lead, "claude:missing").is_err());
}

#[test]
fn a_saved_key_never_reaches_a_child_in_its_settings() {
    let h = Harness::new(Vec::new());
    h.db.update_shared_settings(
        &json!({"agentSettings":{"grok":{"sdkApiKey":"saved-key","mark":"kept"}}}),
        None,
        &h.events,
    )
    .expect("save settings");
    let location = json!({"kind":"posix","path":"/tmp"});
    let launch = child(&h, &parent("codex", full_codex(), location), "grok").expect("child");
    let settings = &launch.config.extra["agentSettings"];
    assert_eq!(settings["mark"], "kept");
    assert!(settings.get("sdkApiKey").is_none());
}

#[test]
fn a_child_reads_training_consent_from_the_current_settings() {
    let h = Harness::new(Vec::new());
    let consent = |allowed: bool| {
        h.db.update_shared_settings(
            &json!({"agentSettings":{"muse":{"allowModelTraining":allowed}}}),
            None,
            &h.events,
        )
        .expect("settings");
    };
    consent(true);
    let location = json!({"kind":"posix","path":"/tmp"});
    let launch = child(&h, &parent("codex", full_codex(), location), "muse").expect("child");
    let live = launch.config.live_agent_settings.expect("live settings");
    assert_eq!(live()["allowModelTraining"], true);
    consent(false);
    assert_eq!(live()["allowModelTraining"], false);
}

#[test]
fn a_childs_request_waits_in_the_parent_and_never_reaches_the_parents_agent() {
    let h = Harness::new(Vec::new());
    h.service
        .dispatch("startThread", &gui_start_payload("t", "codex", "hello"))
        .expect("start");
    let pending = || {
        let state = lock_unpoisoned(&h.service.inner.state);
        let session = &state.sessions["t"];
        (
            session.pending_requests.keys().cloned().collect::<Vec<_>>(),
            session.status,
        )
    };
    let request = format!("{}::r1", Uuid::new_v4());
    h.service.emit_delegated(
        "t",
        json!({"type":"request.opened","threadId":"t","requestId":request,
            "requestType":"command_execution_approval","payload":{}}),
    );
    assert_eq!(
        pending(),
        (vec![request.clone()], ThreadStatus::NeedsApproval)
    );

    // The child may still be waiting when the parent's turn ends.
    let turn = lock_unpoisoned(&h.service.inner.state).sessions["t"]
        .active_turn_id
        .clone()
        .expect("turn");
    let handle = h.backend.latest_handle();
    handle.sink.on_runtime_event(
        json!({"type":"turn.completed","threadId":"t","turnId":turn,"state":"completed"}),
    );
    assert_eq!(
        pending(),
        (vec![request.clone()], ThreadStatus::NeedsApproval)
    );

    let answered = h.service.dispatch(
        "resolveThreadServerRequest",
        &json!({"threadId":"t","requestId":request,"method":"reply","response":{}}),
    );
    assert!(answered.is_err(), "no run owns this request");
    assert!(
        !format!("{:?}", handle.calls()).contains(&request),
        "the parent's agent must not be given the child's request"
    );

    h.service.emit_delegated(
        "t",
        json!({"type":"request.resolved","threadId":"t","requestId":request,"outcome":"cancelled"}),
    );
    assert_eq!(pending(), (Vec::new(), ThreadStatus::Idle));
}

#[test]
fn a_connecting_lead_is_briefed_from_its_thread_and_the_users_guide() {
    let h = Harness::new(Vec::new());
    // The server holds its supervisor weakly.
    let native = Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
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
    h.db.update_shared_settings(
        &json!({"crossagentRoutingGuide":"Prefer small models."}),
        None,
        &h.events,
    )
    .expect("settings");
    h.service
        .dispatch("startThread", &gui_start_payload("t", "codex", "hello"))
        .expect("start");
    let grant = server.crossagent_session_access("t", &[]).expect("grant");
    let id = grant.grant_id();
    lock_unpoisoned(&h.service.inner.state)
        .sessions
        .get_mut("t")
        .expect("session")
        .crossagent_access = Some(grant);
    let (config, guide) = h.service.crossagent_briefing("t", &id);
    assert_eq!(config["model"], "test-model");
    assert_eq!(guide.as_deref(), Some("Prefer small models."));
    assert!(h.service.crossagent_briefing("t", "stale").0.is_null());
}

#[test]
fn asking_for_full_access_does_not_give_a_child_more_than_its_parent() {
    let h = Harness::new(Vec::new());
    let lead = parent(
        "claude",
        json!({"mode":"plan"}),
        json!({"kind":"posix","path":"/tmp"}),
    );
    let catalog = json!({"ranked":[{"provider":"codex","model":{"id":"picked"}}],
        "catalog":{"codex":{"models":[{"value":"picked","efforts":[],"fast":false}]}}});
    let planned = crate::native_supervisor::crossagent_spawn::plan(
        &json!({"prompt":"edit it","permissions":"full-access",
            "fallbacks":[{"provider":"codex"}]}),
        &|_| catalog.clone(),
        None,
    )
    .expect("accepted");
    for agent in &planned[0].targets {
        let launch = child(&h, &lead, &agent.provider).expect("read-only child");
        assert_eq!(launch.access, Access::ReadOnly);
        assert_eq!(launch.config.sandbox_mode.as_deref(), Some("read-only"));
    }
}

fn server_names(launch: &ChildLaunch) -> Vec<String> {
    launch
        .config
        .mcp_servers
        .iter()
        .map(|server| match server {
            McpServer::Http { name, .. } => name.clone(),
            _ => "other".into(),
        })
        .collect()
}

#[test]
fn a_child_gets_its_parents_servers_under_the_parents_switches() {
    let h = Harness::new(Vec::new());
    let _server = super::turns::offer_read_thread(&h);
    super::terminal_launch::create_thread(&h, "lead", "codex");
    let docs = json!({"id":"docs", "name":"docs", "enabled":true,
        "transport":{"type":"stdio", "command":"docs-server", "args":[]}});
    h.db.update_shared_settings(&json!({ "mcpServers": [docs] }), None, &h.events)
        .expect("settings");
    let location = json!({"kind":"posix","path":"/tmp"});
    let mut lead = parent("codex", full_codex(), location);

    let launch = child(&h, &lead, "codex").expect("child");
    assert_eq!(server_names(&launch), ["poracode"], "and never crossagents");
    assert_eq!(launch.config.user_mcp_servers.len(), 1);

    lead.disabled_servers = vec!["app-controls".into()];
    let launch = child(&h, &lead, "codex").expect("child");
    assert!(server_names(&launch).is_empty());

    // Switched off for everyone since the parent started.
    lead.disabled_servers.clear();
    h.db.update_shared_settings(
        &json!({"disabledBuiltInMcpServers":{"app-controls":true}}),
        None,
        &h.events,
    )
    .expect("settings");
    let launch = child(&h, &lead, "codex").expect("child");
    assert!(server_names(&launch).is_empty());
}

#[test]
fn a_crew_set_on_a_running_lead_reaches_its_next_prompt_once() {
    let h = Harness::new(Vec::new());
    let native = Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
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
        .expect("start");
    lock_unpoisoned(&h.service.inner.state)
        .sessions
        .get_mut("t")
        .expect("session")
        .crossagent_access = Some(server.crossagent_session_access("t", &[]).expect("grant"));
    let handle = h.backend.latest_handle();
    let config = json!({"crossagentMcp":true, "crew":{"version":3, "policy":"crew-only",
        "name":"Ship", "roles":[{"id":"build", "label":"Build",
            "selection":{"agentKind":"codex", "model":"m1"}}]}});
    let send = |prompt: &str| {
        let turn_id = lock_unpoisoned(&h.service.inner.state).sessions["t"]
            .active_turn_id
            .clone()
            .expect("turn");
        handle.sink.on_runtime_event(
            json!({"type":"turn.completed", "turnId":turn_id, "state":"completed"}),
        );
        h.service
            .dispatch(
                "sendThreadInput",
                &json!({"threadId":"t", "prompt":prompt, "config":config}),
            )
            .expect("send");
        match handle.calls().pop() {
            Some(RecordedCall::StartTurn { prompt, .. }) => prompt,
            _ => panic!("no turn started"),
        }
    };
    let told = send("Plan it");
    assert!(told.starts_with("[crew] The user gave"), "{told}");
    assert!(told.ends_with("\n\nPlan it"), "{told}");
    assert_eq!(send("Go on"), "Go on");
    server.stop();
}

#[test]
fn a_thread_with_a_crew_it_can_lead_gets_crossagents_without_asking() {
    let h = Harness::new(Vec::new());
    let native = Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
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
    h.service.set_app_controls(Arc::clone(&server));
    let crew = json!({"crew":{"version":3, "policy":"crew-first", "roles":[{"id":"build",
        "label":"Build", "selection":{"agentKind":"codex", "model":"m1"}}]}});
    let flags = |id: &str| {
        let state = lock_unpoisoned(&h.service.inner.state);
        let session = &state.sessions[id];
        (
            session.config["crossagentMcp"] == true,
            session
                .launch_config
                .as_ref()
                .is_some_and(|config| config["crossagentMcp"] == true),
            session.crossagent_access.is_some(),
        )
    };
    let start = |id: &str, config: &Value| {
        let mut payload = gui_start_payload(id, "codex", "hello");
        payload["config"] = config.clone();
        h.service.dispatch("startThread", &payload).expect("start");
    };

    start("led", &crew);
    assert_eq!(flags("led"), (true, true, true));
    // A later message with the client's own settings keeps it.
    let handle = h.backend.latest_handle();
    let turn_id = lock_unpoisoned(&h.service.inner.state).sessions["led"]
        .active_turn_id
        .clone()
        .expect("turn");
    handle
        .sink
        .on_runtime_event(json!({"type":"turn.completed", "turnId":turn_id, "state":"completed"}));
    h.service
        .dispatch(
            "sendThreadInput",
            &json!({"threadId":"led", "prompt":"Go on", "config":crew}),
        )
        .expect("send");
    assert_eq!(flags("led"), (true, true, true));

    start("alone", &json!({}));
    assert_eq!(flags("alone"), (false, false, false));

    // Switched off for everyone, a crew does not bring it back.
    h.db.update_shared_settings(
        &json!({"disabledBuiltInMcpServers":{"crossagents":true}}),
        None,
        &h.events,
    )
    .expect("settings");
    start("off", &crew);
    assert_eq!(flags("off"), (false, false, false));
    server.stop();
}

#[test]
fn a_lead_that_edited_files_itself_is_reminded_with_its_next_prompt_once() {
    let h = Harness::new(Vec::new());
    let native = Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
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
    h.service.set_app_controls(Arc::clone(&server));
    let config = json!({"crew":{"version":3, "policy":"crew-first", "roles":[{"id":"build",
        "label":"Build", "selection":{"agentKind":"codex", "model":"m1"}}]}});
    let mut payload = gui_start_payload("t", "codex", "hello");
    payload["config"] = config.clone();
    h.service.dispatch("startThread", &payload).expect("start");
    let handle = h.backend.latest_handle();
    let turn = || {
        lock_unpoisoned(&h.service.inner.state).sessions["t"]
            .active_turn_id
            .clone()
            .expect("turn")
    };
    let finish = |turn_id: &str| {
        handle.sink.on_runtime_event(
            json!({"type":"turn.completed", "turnId":turn_id, "state":"completed"}),
        );
    };
    let send = |prompt: &str, config: &Value| {
        h.service
            .dispatch(
                "sendThreadInput",
                &json!({"threadId":"t", "prompt":prompt, "config":config}),
            )
            .expect("send");
        match handle.calls().pop() {
            Some(RecordedCall::StartTurn { prompt, .. }) => prompt,
            _ => panic!("no turn started"),
        }
    };
    let edit_three = |turn_id: &str| {
        handle
            .sink
            .on_runtime_event(json!({"type":"turn.started", "turnId":turn_id}));
        for path in ["a", "b", "c"] {
            handle.sink.on_runtime_event(json!({"type":"item.started",
                "itemId":format!("{turn_id}-{path}"), "itemType":"file_change",
                "payload":{"path":path}}));
        }
    };

    finish(&turn());
    assert!(send("Work", &config).ends_with("Work"));
    let first = turn();
    edit_three(&first);
    finish(&first);
    let told = send("Go on", &config);
    assert!(
        told.contains("[crew] Last turn you edited project files directly."),
        "{told}"
    );
    assert!(told.ends_with("\n\nGo on"), "{told}");
    finish(&turn());
    assert!(!send("And now", &config).contains("edited project files"));

    // Plan mode writes plans, not project work.
    let planning = json!({"mode":"plan", "crew":config["crew"]});
    finish(&turn());
    send("Plan it", &planning);
    let second = turn();
    edit_three(&second);
    finish(&second);
    assert!(!send("Carry on", &config).contains("edited project files"));
    server.stop();
}

#[test]
fn a_steer_keeps_the_crew_brief_behind_a_skill_or_unknown_slash_word() {
    for (prompt, briefed) in [
        ("/review this", true),
        ("/unlisted now", true),
        ("/shrink", false),
    ] {
        let h = Harness::new(Vec::new());
        lock_unpoisoned(&h.backend.next_state).supports_native_steer = true;
        let native = Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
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
                Arc::new(
                    crate::settings_authority::SettingsAuthority::open(h._dir.path()).unwrap(),
                ),
                None,
            )
            .with_native_supervisor(Arc::clone(&native)),
        );
        h.service
            .dispatch("startThread", &gui_start_payload("t", "codex", "hello"))
            .expect("start");
        lock_unpoisoned(&h.service.inner.state)
            .sessions
            .get_mut("t")
            .expect("session")
            .crossagent_access = Some(server.crossagent_session_access("t", &[]).expect("grant"));
        let handle = h.backend.latest_handle();
        handle
            .sink
            .on_slash_commands(json!([{"id":"shrink"}, {"id":"review","section":"skills"}]));
        let config = json!({"crossagentMcp":true, "crew":{"version":3, "policy":"crew-only",
            "name":"Ship", "roles":[{"id":"build", "label":"Build",
                "selection":{"agentKind":"codex", "model":"m1"}}]}});
        h.service
            .dispatch(
                "sendThreadInput",
                &json!({"threadId":"t", "prompt":prompt, "config":config}),
            )
            .expect("steer");
        let Some(RecordedCall::SteerTurn { prompt: told, .. }) = handle.calls().pop() else {
            panic!("not steered: {prompt}");
        };
        assert!(told.starts_with(prompt), "{told}");
        assert_eq!(told.contains("[crew] The user gave"), briefed, "{told}");
        server.stop();
    }
}

#[test]
fn a_delegated_child_uses_its_own_app_controls_deadline() {
    let h = Harness::new(Vec::new());
    let server = super::turns::offer_read_thread(&h);
    super::terminal_launch::create_thread(&h, "lead", "codex");
    let lead = parent("codex", full_codex(), json!({"kind":"posix","path":"/tmp"}));
    let launch = child(&h, &lead, "muse").expect("delegated chat");
    let controls = launch
        .config
        .user_mcp_servers
        .iter()
        .find(|server| server.name == "poracode")
        .expect("timed App Controls descriptor before relay selection");
    assert_eq!(controls.timeout_ms, 270_000);
    assert!(server_names(&launch).is_empty());
    drop(launch);
    server.stop();
}
