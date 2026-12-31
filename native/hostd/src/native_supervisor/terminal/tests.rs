use super::super::execd_client::ExecdClientConfig;
use super::*;

#[test]
fn failed_output_ack_remains_due_until_sent() {
    let mut session = LiveTerminalSession {
        id: "shell:test".to_owned(),
        instance_id: "instance".to_owned(),
        is_shell: true,
        project_location: None,
        worktree_path: None,
        start_in_home: false,
        cols: 80,
        rows: 24,
        scrollback: LiveScrollbackRing::new(MAX_TERMINAL_SCROLLBACK_CHARS),
        utf8: Utf8StreamBuffer::default(),
        exited: false,
        exit_code: None,
        latest_title: None,
        latest_cwd: None,
        report_workspace_close: false,
        exit_slot: None,
        handle: None,
        last_acked_gen_id: None,
        last_acked_byte: 0,
        latest_unacked_commit: None,
    };
    assert_eq!(
        session.pending_output_ack("gen", 10),
        Some(("gen".to_owned(), 10))
    );
    // A failed send does not advance the acknowledged watermark.
    assert_eq!(
        session.pending_output_ack("gen", 20),
        Some(("gen".to_owned(), 20))
    );
    session.output_ack_sent("gen", 20);
    assert_eq!(session.pending_output_ack("gen", 21), None);
    assert_eq!(
        session.pending_output_ack("gen", 20 + TERMINAL_ACK_BATCH_BYTES),
        Some(("gen".to_owned(), 20 + TERMINAL_ACK_BATCH_BYTES))
    );
    session.output_ack_sent("gen", 10);
    assert_eq!(session.last_acked_byte, 20);
}

#[test]
fn retained_reads_share_scrollback_until_expiry() {
    let mut state = ServiceState::new();
    state.put_retained(
        "shell".into(),
        RetainedTerminalSnapshot {
            generation: "generation".into(),
            from_cursor: 0,
            to_cursor: 100_000,
            data: "x".repeat(100_000),
            cols: 80,
            rows: 24,
            column_changes: Vec::new(),
            retained_at: Instant::now(),
            workspace_close: None,
        },
    );
    let first = state.get_retained("shell").unwrap();
    let second = state.get_retained("shell").unwrap();
    assert!(Arc::ptr_eq(&first, &second));
    state.remove_retained("shell");
    assert!(state.get_retained("shell").is_none());
    assert_eq!(first.data.len(), 100_000);
}

#[test]
fn crossagent_routing_uses_visible_authenticated_models() {
    let statuses = vec![
        json!({"kind":"codex","label":"Codex","installed":true,"authState":"authenticated",
            "capabilities":{"models":[{"id":"large","label":"Large"},{"id":"small","label":"Small"},{"id":"hidden","label":"Hidden"}]}}),
        json!({"kind":"claude","label":"Claude","installed":true,"authState":"unknown",
            "capabilities":{"models":[{"id":"other","label":"Other"}]}}),
        json!({"kind":"gemini","label":"Gemini","installed":true,"authState":"authenticated",
            "capabilities":{"models":[{"id":"gemini","label":"Gemini"}]}}),
    ];
    let result = crossagent_routing_snapshot(
        &statuses,
        &json!({
            "hiddenModels":{"codex":["hidden"]},
            "favoriteModels":[{"agentKind":"codex","modelId":"small"}],
            "crossagentPausedProviders":["gemini"],
            "crossagentRoutingOverrides":[{"agentKind":"codex","modelId":"hidden","tags":["review"],"updatedAt":1}]
        }),
    );
    assert_eq!(result["providers"].as_array().unwrap().len(), 2);
    assert_eq!(result["ranked"].as_array().unwrap().len(), 2);
    assert_eq!(result["ranked"][0]["model"]["id"], "small");
    assert_eq!(result["ranked"][0]["source"], "favorite");
    assert_eq!(result["ranked"][1]["model"]["id"], "large");
}

#[test]
fn crossagent_routing_only_includes_current_enabled_profiles() {
    let statuses = [
        "codex:work",
        "codex:paused",
        "codex:deleted",
        "acp-generic:fixture-x",
    ]
    .map(|kind| {
        json!({
            "kind":kind,"installed":true,"authState":"authenticated",
            "capabilities":{"models":[{"id":"small","label":"Small"}]}
        })
    });
    let snapshot = crossagent_routing_snapshot(
        &statuses,
        &json!({
            "agentInstances":{
                "work":{"driver":"codex"},
                "paused":{"driver":"codex","enabled":false},
                "fixture-x":{"driver":"acp-generic","config":{"binary":"fixture"}}
            }
        }),
    );
    assert_eq!(snapshot["providers"].as_array().unwrap().len(), 2);
    assert_eq!(snapshot["providers"][0]["kind"], "codex:work");
    assert_eq!(snapshot["providers"][1]["kind"], "acp-generic:fixture-x");
    assert_eq!(snapshot["ranked"].as_array().unwrap().len(), 2);
}

fn make_service(dir: &Path) -> (TerminalAndCoreService, Arc<EventBus>) {
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir)).expect("execd direct client"),
    );
    let bus = Arc::new(EventBus::new());
    let service = TerminalAndCoreService::new(execd, Arc::clone(&bus), None, None);
    (service, bus)
}

#[test]
fn concurrent_shell_admission_respects_limit_and_releases() {
    let temp = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(EmbeddedDb::open(&temp.path().join("state.sqlite")).expect("db"));
    let bus = Arc::new(EventBus::new());
    db.update_shared_settings(
        &json!({"hostResourceAdmission": {"maxActiveTerminalShells": 1}}),
        None,
        &bus,
    )
    .expect("settings");
    let execd =
        Arc::new(ExecdClient::new(ExecdClientConfig::direct_only(temp.path())).expect("execd"));
    let service = TerminalAndCoreService::new(execd, bus, Some(db), None);
    let first = service.check_shell_admission("first", "").expect("first");
    std::thread::scope(|scope| {
        let service = &service;
        scope
            .spawn(move || {
                assert!(service.check_shell_admission("second", "").is_err());
                assert!(service.check_shell_admission("first", "").is_err());
                assert_eq!(
                    service.get_resource_admission_status((0, 0), (0, 0))["usage"]["terminalShells"]
                        ["pending"],
                    1
                );
            })
            .join()
            .expect("join");
    });
    drop(first);
    assert!(service.check_shell_admission("second", "").is_ok());
}

#[test]
fn handles_all_twenty_terminal_and_core_methods() {
    let temp = tempfile::tempdir().expect("tempdir");
    let (service, _) = make_service(temp.path());
    for method in TERMINAL_AND_CORE_METHODS {
        assert!(
            service.handles_method(method),
            "missing handler for {method}"
        );
    }
    assert!(!service.handles_method("unknownMethod"));
}

#[test]
fn live_scrollback_ring_bounds_at_200k_utf16_without_splitting_surrogates() {
    let mut ring = LiveScrollbackRing::new(MAX_TERMINAL_SCROLLBACK_CHARS);
    let emoji_block = "😀".repeat(50_000); // 100,000 UTF-16 units
    ring.append(&emoji_block, Some(120));
    ring.append(&emoji_block, Some(120));
    ring.append("z", Some(120)); // total = 200,001 -> trims 1 leading 2-unit emoji => 199,999

    let text = ring.materialize();
    assert_eq!(utf16_len(&text), MAX_TERMINAL_SCROLLBACK_CHARS - 1);
    assert!(text.starts_with('😀'));
    assert!(text.ends_with('z'));
    assert_eq!(ring.output_length, 200_001);
    assert_eq!(ring.from_cursor, 2);
}

#[cfg(unix)]
#[test]
fn start_write_resize_snapshot_control_and_close_shell_lifecycle() {
    let temp = tempfile::tempdir().expect("tempdir");
    let (service, bus) = make_service(temp.path());
    let (_sub_id, rx) = bus.subscribe();
    let (_v3_sub_id, v3_rx) = bus.subscribe_v3(true);

    let location = json!({
        "kind": "posix",
        "path": temp.path().to_string_lossy(),
    });
    let start_res = service
        .dispatch(
            "startShell",
            &json!({
                "shellId": "shell:ws-1",
                "projectLocation": location,
                "initialSize": { "cols": 80, "rows": 24 },
            }),
        )
        .expect("startShell");
    assert_eq!(start_res, Value::Null);

    let snapshots = service
        .dispatch("getTerminalShellSnapshots", &json!({}))
        .expect("getTerminalShellSnapshots");
    assert_eq!(snapshots.as_array().unwrap().len(), 1);
    assert_eq!(snapshots[0]["terminalId"], "shell:ws-1");

    let list = service
        .dispatch("listTerminals", &json!({}))
        .expect("listTerminals");
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["kind"], "shell");

    service
        .dispatch(
            "resizeTerminal",
            &json!({ "threadId": "shell:ws-1", "cols": 100, "rows": 35 }),
        )
        .expect("resizeTerminal");
    let size = service
        .dispatch("readTerminalSize", &json!({ "threadId": "shell:ws-1" }))
        .expect("readTerminalSize");
    assert_eq!(size, json!({ "cols": 100, "rows": 35 }));

    service
        .dispatch(
            "writeTerminal",
            &json!({ "threadId": "shell:ws-1", "data": "echo TERMINAL_SVC_OK\n" }),
        )
        .expect("writeTerminal");

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let sb = service
            .dispatch(
                "readTerminalScrollback",
                &json!({ "threadId": "shell:ws-1" }),
            )
            .expect("readTerminalScrollback");
        if sb.as_str().unwrap_or("").contains("TERMINAL_SVC_OK") {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for shell output"
        );
        std::thread::sleep(Duration::from_millis(20));
    }

    let snap = service
        .dispatch("readTerminalSnapshot", &json!({ "threadId": "shell:ws-1" }))
        .expect("readTerminalSnapshot");
    assert_eq!(snap["processState"], "running");
    assert!(snap["data"].as_str().unwrap().contains("TERMINAL_SVC_OK"));

    let ctrl_read = service
        .dispatch(
            "controlWorkspaceTerminal",
            &json!({
                "version": 1,
                "terminalId": "shell:ws-1",
                "projectLocation": location,
                "command": { "action": "read" }
            }),
        )
        .expect("controlWorkspaceTerminal read");
    assert_eq!(ctrl_read["action"], "read");
    assert!(
        ctrl_read["data"]
            .as_str()
            .unwrap()
            .contains("TERMINAL_SVC_OK")
    );

    let ctrl_close = service
        .dispatch(
            "controlWorkspaceTerminal",
            &json!({
                "version": 1,
                "terminalId": "shell:ws-1",
                "projectLocation": location,
                "command": { "action": "close" }
            }),
        )
        .expect("controlWorkspaceTerminal close");
    assert_eq!(ctrl_close, json!({ "action": "close", "confirmed": true }));

    // Verify EventBus published thread-output (with fromCursor) and terminal-exited events.
    let mut saw_output = false;
    let mut saw_exited = false;
    let drain_until = Instant::now() + Duration::from_secs(1);
    while Instant::now() < drain_until && (!saw_output || !saw_exited) {
        if let Ok(crate::events::BusMessage::TerminalOutput(ev)) =
            v3_rx.recv_timeout(Duration::from_millis(25))
            && ev.get("type").and_then(Value::as_str) == Some("thread-output")
            && ev.get("fromCursor").and_then(Value::as_u64).is_some()
        {
            saw_output = true;
        }
        if let Ok((_seq, frame_str)) = rx.recv_timeout(Duration::from_millis(25))
            && let Ok(frame) = serde_json::from_str::<Value>(&frame_str)
            && frame["event"]["type"].as_str() == Some("terminal-exited")
        {
            saw_exited = true;
        }
    }
    assert!(saw_output, "expected thread-output event on EventBus");
    assert!(saw_exited, "expected terminal-exited event on EventBus");
}

#[test]
fn windows_shell_selection_honors_path_override_and_arguments() {
    let available = vec![
        json!({ "path": r"C:\Program Files\PowerShell\7\pwsh.exe", "kind": "pwsh" }),
        json!({ "path": r"C:\Windows\System32\cmd.exe", "kind": "cmd" }),
    ];
    let mut settings = Map::new();
    settings.insert("windowsShellPath".into(), json!("auto"));
    settings.insert(
        "windowsShellArguments".into(),
        json!("-NoProfile -Command \"Write-Host 'hi'\""),
    );
    let (shell, args) =
        select_windows_shell_from_available(Some(&available), "preferred", Some(&settings));
    assert_eq!(shell, r"C:\Program Files\PowerShell\7\pwsh.exe");
    assert_eq!(
        args,
        vec!["-NoLogo", "-NoProfile", "-Command", "Write-Host 'hi'"]
    );

    let (ps_shell, ps_args) =
        select_windows_shell_from_available(Some(&available), "powershell", Some(&settings));
    assert_eq!(ps_shell, r"C:\Program Files\PowerShell\7\pwsh.exe");
    assert_eq!(ps_args, vec!["-NoLogo"]);

    settings.insert(
        "windowsShellPath".into(),
        json!(r"c:\windows\system32\cmd.exe"),
    );
    let (cmd_shell, cmd_args) =
        select_windows_shell_from_available(Some(&available), "preferred", Some(&settings));
    assert_eq!(cmd_shell, r"C:\Windows\System32\cmd.exe");
    assert_eq!(cmd_args, vec!["-NoProfile", "-Command", "Write-Host 'hi'"]);
}

#[test]
fn workflow_get_run_and_agent_chat_parse_manifest_and_jsonl() {
    let temp = tempfile::tempdir().expect("tempdir");
    let manifest_path = temp.path().join("wf_1.json");
    let transcript_dir = temp.path().join("transcripts");
    fs::create_dir_all(&transcript_dir).expect("mkdir");

    fs::write(
        &manifest_path,
        json!({
            "runId": "wf_1",
            "status": "running",
            "phases": [{ "title": "Review" }],
            "workflowProgress": [
                { "type": "workflow_agent", "agentId": "a1", "label": "review:1", "phaseTitle": "Review", "state": "progress" }
            ]
        })
        .to_string(),
    )
    .expect("write manifest");

    fs::write(
        transcript_dir.join("agent-a1.jsonl"),
        [
            json!({ "type": "user", "message": { "content": "Inspect diff" } }).to_string(),
            json!({ "type": "assistant", "message": { "model": "claude-sonnet", "content": [{ "type": "text", "text": "Looks good." }] } }).to_string(),
        ]
        .join("\n"),
    )
    .expect("write jsonl");

    let (service, _) = make_service(temp.path());
    let location = json!({ "kind": "posix", "path": temp.path().to_string_lossy() });

    let run_res = service
        .dispatch(
            "workflowGetRun",
            &json!({
                "manifestPath": manifest_path.to_string_lossy(),
                "transcriptDir": transcript_dir.to_string_lossy(),
                "includeAgentChats": true,
                "location": location,
            }),
        )
        .expect("workflowGetRun");
    assert_eq!(run_res["run"]["runId"], "wf_1");
    assert_eq!(run_res["run"]["phases"][0]["agents"][0]["state"], "running");
    assert_eq!(
        run_res["run"]["phases"][0]["agents"][0]["model"],
        "claude-sonnet"
    );

    let chat_res = service
        .dispatch(
            "workflowAgentChat",
            &json!({
                "threadId": "wf-thread-1",
                "transcriptDir": transcript_dir.to_string_lossy(),
                "agentId": "a1",
                "agentFinished": true,
                "location": location,
            }),
        )
        .expect("workflowAgentChat");
    let events = chat_res["events"].as_array().unwrap();
    assert_eq!(events.len(), 5);
    assert_eq!(events[0]["itemType"], "user_message");
    assert_eq!(events[2]["itemType"], "assistant_message");
    assert_eq!(events[3]["stream"], "assistant_text");
    assert_eq!(events[3]["delta"], "Looks good.");
}

#[test]
fn crossagent_routing_confirmations_work() {
    let temp = tempfile::tempdir().expect("tempdir");
    let (service, _) = make_service(temp.path());

    let routing = service
        .dispatch("getCrossagentRouting", &json!({}))
        .expect("getCrossagentRouting");
    assert!(routing["ranked"].as_array().unwrap().is_empty());
    assert!(routing["providers"].as_array().unwrap().is_empty());

    let r_id = Uuid::new_v4().to_string();
    let s_id = Uuid::new_v4().to_string();
    service
        .dispatch(
            "confirmCrossagentRoutingOverride",
            &json!({ "requestId": r_id, "ok": true }),
        )
        .expect("confirmCrossagentRoutingOverride");
    assert_eq!(service.take_routing_confirmation(&r_id), Some((true, None)));
    service
        .dispatch(
            "confirmSupervisorSettingsEdits",
            &json!({ "requestId": s_id, "ok": false, "error": "denied" }),
        )
        .expect("confirmSupervisorSettingsEdits");
    assert_eq!(
        service.take_settings_confirmation(&s_id),
        Some((false, Some("denied".to_owned())))
    );

    let admission = service
        .dispatch("getResourceAdmissionStatus", &json!({}))
        .expect("getResourceAdmissionStatus");
    assert_eq!(admission["resolution"]["kind"], "missing");
    assert_eq!(admission["usage"]["total"], 0);
}

#[cfg(unix)]
#[test]
fn thread_terminal_scrollback_persists_into_embedded_db_and_reads_baseline() {
    let temp = tempfile::tempdir().expect("tempdir");
    let db = Arc::new(EmbeddedDb::open(&temp.path().join("state.sqlite")).expect("open db"));
    let bus = Arc::new(EventBus::new());
    db.upsert_project(
        &json!({
            "id": "p1",
            "name": "Proj",
            "location": { "kind": "posix", "path": temp.path().to_string_lossy() },
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &bus,
    )
    .expect("project");
    db.upsert_thread(
        &json!({
            "id": "t-persist",
            "projectId": "p1",
            "name": "Thread",
            "agentKind": "claude",
            "presentationMode": "terminal",
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
        0,
        &bus,
    )
    .expect("thread");

    let sb = Arc::new(TerminalScrollbackPersistence::with_defaults(Arc::clone(
        &db,
    )));
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(temp.path())).expect("execd direct"),
    );
    let service = TerminalAndCoreService::new(
        execd,
        Arc::clone(&bus),
        Some(Arc::clone(&db)),
        Some(Arc::clone(&sb)),
    );

    let mut params = ExecdStartParams::new("t-persist", "/bin/sh", temp.path().to_string_lossy());
    params.args = vec!["-c".to_owned(), "printf 'PERSIST_OK\\n'".to_owned()];
    service
        .start_thread_terminal("t-persist", params, None, None)
        .expect("start_thread_terminal");

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let live = service
            .dispatch(
                "readTerminalScrollback",
                &json!({ "threadId": "t-persist" }),
            )
            .expect("readTerminalScrollback");
        if live.as_str().unwrap_or("").contains("PERSIST_OK") {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for thread output"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    service.clean_shutdown();
    let baseline = service
        .dispatch(
            "readTerminalScrollback",
            &json!({ "threadId": "t-persist" }),
        )
        .expect("baseline read");
    assert!(baseline.as_str().unwrap_or("").contains("PERSIST_OK"));

    let tasks = service
        .dispatch(
            "readThreadBackgroundTasks",
            &json!({ "threadId": "t-persist" }),
        )
        .expect("readThreadBackgroundTasks");
    assert_eq!(tasks, json!([]));
    service.set_thread_background_tasks("t-persist", vec![json!({ "taskId": "bg-1" })]);
    let tasks = service
        .dispatch(
            "readThreadBackgroundTasks",
            &json!({ "threadId": "t-persist" }),
        )
        .expect("readThreadBackgroundTasks");
    assert_eq!(tasks.as_array().unwrap().len(), 1);

    assert!(service.dispatch("listWslDistros", &json!({})).is_ok());
    assert!(
        service
            .dispatch("getAvailableWindowsShells", &json!({}))
            .is_ok()
    );
}

#[test]
fn windows_shell_args_and_configured_paths_are_parsed_cleanly() {
    assert_eq!(
        parse_windows_shell_arguments(r#"-NoProfile -File "C:\profile scripts\init.ps1""#),
        vec!["-NoProfile", "-File", r"C:\profile scripts\init.ps1"]
    );
    let available = vec![
        json!({ "path": r"C:\Program Files\PowerShell\7\pwsh.exe", "kind": "pwsh" }),
        json!({ "path": r"C:\Windows\System32\cmd.exe", "kind": "cmd" }),
    ];
    let settings = json!({
        "windowsShellPath": r"C:\Program Files\PowerShell\7\pwsh.exe",
        "windowsInternalShellPath": r"C:\Windows\System32\cmd.exe",
        "windowsShellArguments": "-NoProfile",
    });
    let settings_map = settings.as_object();
    let (cmd, args) =
        select_windows_shell_from_available(Some(&available), "preferred", settings_map);
    assert_eq!(cmd, r"C:\Program Files\PowerShell\7\pwsh.exe");
    assert_eq!(args, vec!["-NoLogo", "-NoProfile"]);

    let (internal_cmd, internal_args) =
        select_windows_shell_from_available(Some(&available), "powershell", settings_map);
    assert_eq!(internal_cmd, r"C:\Windows\System32\cmd.exe");
    assert!(internal_args.is_empty());
}

#[test]
fn a_project_script_runs_in_the_worktree_and_leaves_no_shell() {
    let temp = tempfile::tempdir().expect("tempdir");
    let (service, _) = make_service(temp.path());
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    let location = json!({ "kind": kind, "path": temp.path().to_string_lossy() });
    service
        .run_script(&location, "# leave a mark\nmkdir cleaned\n")
        .expect("script");
    assert!(temp.path().join("cleaned").is_dir());
    assert!(lock_unpoisoned(&service.state).sessions.is_empty());
}

#[test]
fn only_a_failed_setup_script_leaves_its_shell_open() {
    let temp = tempfile::tempdir().expect("tempdir");
    let (service, _) = make_service(temp.path());
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    let start = |shell_id: &str, script: &str| {
        let request = json!({
            "shellId": shell_id,
            "projectLocation": { "kind": kind, "path": temp.path().to_string_lossy() },
            "windowsShellRuntime": "powershell",
        });
        service
            .start_shell(&request, Some(ProjectScript::Setup(script)))
            .expect("setup shell");
    };
    let good = temp.path().join("good");
    let wait_until = |phase: &str, done: &dyn Fn() -> bool| {
        let deadline = Instant::now() + Duration::from_secs(30);
        while !done() {
            assert!(
                Instant::now() < deadline,
                "timed out waiting for {phase} (good created={}, good tracked={}, bad tracked={})",
                good.is_dir(),
                service.tracks_shell("shell:good"),
                service.tracks_shell("shell:bad"),
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    };

    start("shell:good", "mkdir good\n");
    wait_until("successful setup to finish", &|| {
        good.is_dir() && !service.tracks_shell("shell:good")
    });
    assert!(service.execd().thread_scopes_clear("shell:good"));

    start("shell:bad", "git --no-such-flag\n");
    wait_until("the setup error", &|| {
        let snapshot = service.read_terminal_snapshot("shell:bad");
        snapshot["processState"] == "running"
            && snapshot["data"]
                .as_str()
                .is_some_and(|s| s.contains("no-such-flag"))
    });
    // Long enough for a shell that was going to exit to have done so.
    std::thread::sleep(Duration::from_secs(3));
    assert_eq!(
        service.read_terminal_snapshot("shell:bad")["processState"],
        "running"
    );
    // A stale registry entry or echoed input cannot create the directory.
    service
        .write_terminal(&json!({"threadId":"shell:bad","data":"mkdir recovered\n"}))
        .expect("write to failed setup shell");
    wait_until("the interactive shell to run input", &|| {
        temp.path().join("recovered").is_dir()
    });
    assert_eq!(service.close_shell("shell:bad").expect("close"), Some(true));
    assert!(!service.tracks_shell("shell:bad"));
}
