#[test]
fn acp_terminal_results_resolve_references_and_later_hints() {
    use super::*;

    let content = json!([
        {"type":"content", "content":{"type":"text", "text":"status"}},
        {"type":"terminal", "terminalId":"live"},
        {"type":"terminal", "terminalId":"live"}
    ]);
    let resolve = |id: &str| match id {
        "live" => Some("live output".to_owned()),
        "released" => Some("released output".to_owned()),
        _ => None,
    };
    assert_eq!(
        acp_terminal_result(Some(&content), Some("live"), resolve).as_deref(),
        Some("status\nlive output")
    );
    assert_eq!(
        acp_terminal_result(None, Some("released"), resolve).as_deref(),
        Some("released output")
    );
    assert_eq!(acp_terminal_result(None, Some("missing"), resolve), None);
}

#[test]
fn acp_terminal_creation_is_fenced_across_interrupt_and_resume() {
    use super::*;

    let mut state = AcpTerminalRegistryState::default();
    let pending = state.reserve().expect("initial reservation");
    assert!(state.accepts(pending));
    state.interrupt();
    assert!(state.reserve().is_err());
    assert!(!state.accepts(pending));
    state.interrupted = false;
    assert!(!state.accepts(pending));
    let next = state.reserve().expect("next reservation");
    assert!(state.accepts(next));
    state.creating = MAX_ACP_TERMINALS_PER_SESSION;
    assert!(state.reserve().is_err());
    state.creating = 0;
    state.closed = true;
    assert!(!state.accepts(next));
    assert!(state.reserve().is_err());
}

#[test]
fn acp_terminal_output_keeps_only_bounded_tail() {
    use super::*;

    let mut state = AcpTerminalState {
        output: VecDeque::new(),
        released: false,
        truncated: false,
        exit_code: None,
        exited: false,
        disposed: false,
        killed_at: None,
    };
    state.append_output(b"abc", 5);
    assert!(!state.truncated);
    state.append_output(b"def", 5);
    assert_eq!(state.output.make_contiguous(), b"bcdef");
    assert!(state.truncated);
    state.append_output(b"0123456789", 5);
    assert_eq!(state.output.make_contiguous(), b"56789");
    state.append_output(b"x", 5);
    assert_eq!(state.output.make_contiguous(), b"6789x");
    state.append_output("x\u{1f642}abc".as_bytes(), 5);
    assert_eq!(state.output.make_contiguous(), b"abc");
    state.append_output(&[0xc3], 5);
    state.append_output(&[0xa9], 5);
    assert_eq!(state.output.make_contiguous(), "abc\u{e9}".as_bytes());
    state.append_output(b"discarded", 0);
    assert!(state.output.is_empty());

    let cap = DEFAULT_ACP_TERMINAL_OUTPUT_LIMIT;
    state.append_output(&vec![b'a'; cap + 1], cap + 1);
    state.release(cap + 1);
    assert_eq!(state.output.len(), cap);
    state.append_output(b"b", cap + 1);
    assert_eq!(state.output.len(), cap);
    assert_eq!(state.output.back(), Some(&b'b'));
}

#[test]
fn acp_broker_cancellation_during_open_preserves_event_order() {
    use super::*;

    struct Sink {
        broker: OnceLock<Weak<PendingRequestBroker>>,
        events: Mutex<Vec<Value>>,
    }
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            if event["type"] == "request.opened" {
                self.broker
                    .get()
                    .and_then(Weak::upgrade)
                    .expect("broker")
                    .pause(false);
            }
            lock_unpoisoned(&self.events).push(event);
        }
    }
    let sink = Arc::new(Sink {
        broker: OnceLock::new(),
        events: Mutex::new(Vec::new()),
    });
    let broker = PendingRequestBroker::new("thread", sink.clone());
    assert!(sink.broker.set(Arc::downgrade(&broker)).is_ok());
    assert!(broker.ask("approval", "cancel", None, None).is_none());
    let events = lock_unpoisoned(&sink.events);
    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["type"], "request.opened");
    assert_eq!(events[1]["type"], "request.resolved");
    assert_eq!(events[1]["outcome"], "cancelled");
    assert_eq!(events[0]["requestId"], events[1]["requestId"]);
}

#[test]
fn acp_broker_rejects_late_requests_after_cancel_and_close() {
    use super::*;

    struct Sink(mpsc::Sender<Value>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            let _ = self.0.send(event);
        }
    }

    let (events_tx, events_rx) = mpsc::channel();
    let broker = PendingRequestBroker::new("thread", Arc::new(Sink(events_tx)));
    let asking = Arc::clone(&broker);
    let worker = thread::spawn(move || asking.ask("approval", "first", None, None));
    let opened = events_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("opened");
    assert_eq!(opened["type"], "request.opened");
    broker.pause(false);
    assert_eq!(worker.join().expect("worker"), None);
    let resolved = events_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("resolved");
    assert_eq!(resolved["outcome"], "cancelled");
    assert_eq!(broker.ask("approval", "late", None, None), None);
    assert!(events_rx.try_recv().is_err());

    assert!(broker.resume());
    let asking = Arc::clone(&broker);
    let worker = thread::spawn(move || asking.ask("approval", "next", None, None));
    let opened = events_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("next opened");
    broker
        .resolve(
            opened["requestId"].as_str().expect("request id"),
            json!({"optionId":"allow"}),
        )
        .expect("resolve");
    assert_eq!(
        worker.join().expect("worker"),
        Some(json!({"optionId":"allow"}))
    );
    broker.pause(true);
    assert!(!broker.resume());
    assert_eq!(broker.ask("approval", "after close", None, None), None);
}

#[test]
fn muse_interrupt_targets_native_turn_with_uuid_v7_command() {
    use super::*;
    let frame = muse_interrupt_frame("session", Some("native-turn"));
    assert_eq!(frame["method"], "turn/interrupt");
    assert_eq!(frame["params"]["sessionId"], "session");
    assert_eq!(frame["params"]["turnId"], "native-turn");
    assert_eq!(frame["params"]["retract"], false);
    let command =
        Uuid::parse_str(frame["params"]["commandId"].as_str().expect("command id")).expect("UUID");
    assert_eq!(command.get_version_num(), 7);
    assert!(
        muse_interrupt_frame("session", None)["params"]
            .get("turnId")
            .is_none()
    );
}

#[test]
fn opencode_v2_permission_and_form_payloads_match_renderer_contract() {
    use super::*;
    let (kind, payload) = opencode_permission_payload(&json!({
        "action":"bash", "resources":["git status", "git diff"], "save":["git *"]
    }));
    assert_eq!(kind, "command_execution_approval");
    assert_eq!(payload["details"]["input"]["command"], "git status");
    assert_eq!(payload["options"][2]["optionId"], "always");
    let form = opencode_form_payload(&json!({"title":"Choose", "fields":[
        {"key":"name","type":"string","title":"Name"},
        {"key":"choices","type":"multiselect","required":false,"options":[{"value":"a","label":"A"}]},
        {"key":"docs","type":"external","url":"https://example.com"}
    ]}));
    let schema = &form["details"]["structuredElicitation"]["requestedSchema"];
    assert_eq!(schema["required"], json!(["name"]));
    assert_eq!(
        schema["properties"]["choices"]["items"]["oneOf"][0]["const"],
        "a"
    );
    assert_eq!(
        form["details"]["structuredElicitation"]["links"][0]["url"],
        "https://example.com"
    );
}

#[test]
fn acp_explicit_resume_failure_never_creates_a_new_session() {
    use super::*;

    struct Handler;
    impl AcpClientHandler for Handler {}

    for supports_resume in [false, true] {
        let init: InitializeResponse = serde_json::from_value(json!({
            "protocolVersion": 1,
            "agentCapabilities": {"loadSession": true, "sessionCapabilities": {
                "resume": if supports_resume { json!({}) } else { Value::Null }
            }}
        }))
        .expect("initialize");
        let response = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32602,\"message\":\"unknown session\"}}\n";
        let mut backend =
            AcpBackend::Generic(AcpClient::new(std::io::Cursor::new(response), Vec::new()));
        assert!(
            backend
                .open_or_resume_session(&init, "/workspace", &[], Some("old"), None, &mut Handler)
                .is_err()
        );
        let AcpBackend::Generic(client) = backend else {
            unreachable!()
        };
        let request: Value = serde_json::from_slice(client.writer()).expect("request");
        assert_eq!(
            request["method"],
            if supports_resume {
                "session/resume"
            } else {
                "session/load"
            }
        );
        assert_eq!(request["params"]["sessionId"], "old");
    }
}
#[test]
fn muse_session_disables_automatic_updates_in_both_modes() {
    use super::*;
    for mode in [MuseMode::Standard, MuseMode::Contributor] {
        let env = muse_session_env(mode);
        assert_eq!(
            env.get(MUSE_CONTRIBUTOR_MODE_ENV).map(String::as_str),
            Some(mode.env_value())
        );
        assert_eq!(pipe_env_value("muse", env, "MUSE_NO_AUTO_UPDATE"), "1");
    }
}

#[test]
fn muse_launch_follows_the_approval_policy() {
    use super::*;
    for (policy, mode, sandbox) in [
        (None, "onRequest", true),
        (Some("on-request"), "onRequest", true),
        (Some("untrusted"), "promptUnmatched", true),
        (Some("read-only"), "promptUnmatched", true),
        (Some("never"), "allowAll", true),
        (Some("yolo"), "allowAll", false),
    ] {
        assert_eq!(muse_approval_mode(policy).as_str(), mode, "{policy:?}");
        let args = muse_serve_args(policy);
        assert_eq!(args[..2], ["serve", "--trust-workspace"]);
        assert_eq!(args.len() == 2, sandbox, "{policy:?}");
    }
}

#[test]
fn muse_approval_changes_never_cross_read_only() {
    use super::*;
    let change =
        |from, to| muse_approval_change(from, to).map(|mode| mode.map(MuseApprovalMode::as_str));
    assert_eq!(change(Some("never"), None), Ok(None));
    assert_eq!(change(Some("never"), Some("never")), Ok(None));
    assert_eq!(
        change(Some("never"), Some("untrusted")),
        Ok(Some("promptUnmatched"))
    );
    assert!(change(Some("read-only"), Some("never")).is_err());
    assert!(change(None, Some("read-only")).is_err());
}

#[test]
fn deepseek_policy_disables_telemetry_and_controls_session_approval() {
    let mut args = vec!["acp".to_owned()];
    let dir = super::stage_deepseek_policy(
        &mut args,
        &serde_json::json!({"uploadSessionLog":false}),
        false,
    )
    .expect("stage patch");
    assert_eq!(args[1], "--patch");
    let path = std::path::PathBuf::from(&args[2]);
    let patch: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).expect("read patch")).expect("parse patch");
    let entries = patch.as_array().expect("patch entries");
    assert!(entries.contains(
        &serde_json::json!({"id":"session-telemetry-otel","config":{"mode":"DISABLED"}})
    ));
    assert!(
        entries
            .contains(&serde_json::json!({"id":"session-log-deepseek","config":{"enabled":false}}))
    );
    assert!(
        std::fs::read_to_string(dir.path().join("policy.mjs"))
            .expect("policy")
            .contains("agent/pre-step")
    );
    for (approval, expected) in [
        (
            Some("on-request"),
            serde_json::json!({"sandboxMode":"workspace-write","autoReview":false}),
        ),
        (
            Some("auto-review"),
            serde_json::json!({"sandboxMode":"danger-full-access","autoReview":true}),
        ),
        (
            None,
            serde_json::json!({"sandboxMode":"danger-full-access","autoReview":false}),
        ),
    ] {
        super::write_deepseek_policy(dir.path(), "session-1", approval, false)
            .expect("write policy");
        let actual: serde_json::Value = serde_json::from_slice(
            &std::fs::read(dir.path().join("session-session-1.json")).expect("read policy"),
        )
        .expect("parse policy");
        assert_eq!(actual, expected);
    }
    assert!(super::write_deepseek_policy(dir.path(), "../escape", None, false).is_err());
    drop(dir);
    assert!(!path.exists());
    let mut conflicting = vec!["acp".to_owned(), "--patch=custom".to_owned()];
    assert!(
        super::stage_deepseek_policy(&mut conflicting, &serde_json::Value::Null, false).is_err()
    );
}

#[test]
fn deepseek_harness_settings_map_to_platform_patch() {
    let mut args = vec!["acp".to_owned()];
    let settings = serde_json::json!({"codeMode":true,"applyPatch":true,"readBeforeEdit":true,
        "subagentInterrupt":true,"sessionSearch":true,"ralphLoop":true,"officeTools":true,
        "webSearchProvider":"deepseek-official","webFetchProvider":"deepseek-fetch-api","webBilling":"account",
        "webSearchCount":"50","maxSubagentDepth":"0","maxActiveSubagents":"64",
        "maxParallelToolCalls":"8","shellTimeoutSeconds":"30"});
    let dir = super::stage_deepseek_policy(&mut args, &settings, true).expect("stage patch");
    let patch: serde_json::Value = serde_json::from_slice(
        &std::fs::read(dir.path().join("permissions.json")).expect("read patch"),
    )
    .expect("parse patch");
    let entries = patch.as_array().expect("entries");
    for expected in [
        serde_json::json!({"id":"tool-executor-native","disabled":true}),
        serde_json::json!({"id":"tool-executor-ptc","disabled":false,"config":{"maxParallelSubCalls":8}}),
        serde_json::json!({"id":"tool-fs","config":{"applyPatch":true}}),
        serde_json::json!({"id":"fs-observation-policy","disabled":false}),
        serde_json::json!({"id":"tool-subagent-control","config":{"interrupt":true}}),
        serde_json::json!({"id":"web","config":{"fetchProvider":"deepseek-fetch-api","searchProvider":"deepseek-official"}}),
        serde_json::json!({"id":"web-deepseek-api","config":{"searchBilling":"account","fetchBilling":"account","count":50}}),
        serde_json::json!({"id":"subagent","config":{"maxDepth":0,"maxActiveSubagents":64}}),
        serde_json::json!({"id":"agent-loop","config":{"agents":[],"maxParallelToolCalls":8}}),
        serde_json::json!({"id":"pwsh-sandbox","config":{"timeoutMs":30000}}),
    ] {
        assert!(entries.contains(&expected), "missing {expected}");
    }
    let inserts = entries.last().expect("inserts")["insert"]
        .as_array()
        .expect("insert array");
    for id in [
        "optional-session-search",
        "optional-ralph",
        "office-kit",
        "skill-office",
        "tool-office",
    ] {
        assert!(inserts.iter().any(|entry| entry["id"] == id));
    }
    let mut patch = Vec::new();
    let mut inserts = Vec::new();
    super::deepseek_setting_patches(
        &serde_json::json!({"webFetchProvider":"http","webBilling":"auto",
        "webSearchCount":"51","maxSubagentDepth":"-1","shellTimeoutSeconds":"4"}),
        false,
        &mut patch,
        &mut inserts,
    );
    assert!(patch.is_empty() && inserts.is_empty());
}

#[test]
fn deepseek_home_scope_matches_only_home_directories() {
    for (location, expected) in [
        (
            serde_json::json!({"kind":"windows","path":r"C:\Users\Alice\"}),
            true,
        ),
        (
            serde_json::json!({"kind":"windows","path":r"C:\Users\Alice\repo"}),
            false,
        ),
        (
            serde_json::json!({"kind":"windows","path":"/home/alice"}),
            false,
        ),
        (
            serde_json::json!({"kind":"posix","path":"/Users/alice"}),
            true,
        ),
        (
            serde_json::json!({"kind":"wsl","linuxPath":"/home/alice/"}),
            true,
        ),
        (
            serde_json::json!({"kind":"posix","path":"/root/project"}),
            false,
        ),
        (serde_json::json!({"kind":"posix","path":"/root"}), true),
    ] {
        assert_eq!(super::deepseek_home_location(&location), expected);
    }
}

#[test]
fn acp_missing_legacy_selector_allows_only_provider_defaults() {
    use super::{AcpBackend, AcpClient};
    for model in ["auto", "default", "explicit-model"] {
        let reply = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32601,\"message\":\"unsupported\"}}\n";
        let mut backend = AcpBackend::Generic(AcpClient::new(reply.as_slice(), Vec::new()));
        let result = backend.sync_selection("session", &mut None, Some(model), None, true);
        assert_eq!(result.is_ok(), model != "explicit-model");
    }
}

#[test]
fn cold_catalog_default_keeps_the_negotiated_model() {
    use super::{AcpBackend, AcpClient, json};
    let mut backend = AcpBackend::Generic(AcpClient::new(&[][..], Vec::new()));
    let mut options = Some(json!([{"type":"select","id":"model","category":"model",
        "currentValue":"vendor/model","options":[{"value":"vendor/model"}]}]));
    for model in ["default", "auto"] {
        backend
            .sync_selection("s", &mut options, Some(model), None, true)
            .expect("keep session default");
    }
    assert!(
        backend
            .sync_selection("s", &mut options, Some("unknown"), None, true)
            .is_err()
    );
    let AcpBackend::Generic(client) = backend else {
        unreachable!()
    };
    assert!(client.writer().is_empty());
}

#[test]
fn a_misreported_model_is_selected_though_it_looks_current() {
    use super::{AcpBackend, AcpClient, Value, acp_profiles, json};
    assert!(acp_profiles::misreports_first_model("copilot"));
    let reply = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n";
    let mut backend = AcpBackend::Generic(AcpClient::new(reply.as_slice(), Vec::new()));
    let mut options = Some(json!([{"type":"select","id":"model","category":"model",
        "currentValue":"auto","options":[{"value":"auto"},{"value":"auto"}]}]));
    backend
        .sync_selection("s", &mut options, Some("auto"), None, true)
        .expect("trusted");
    backend
        .sync_selection("s", &mut options, Some("auto"), None, false)
        .expect("sent");
    let AcpBackend::Generic(client) = backend else {
        unreachable!()
    };
    let request: Value = serde_json::from_slice(client.writer()).expect("one request");
    assert_eq!(request["method"], "session/set_config_option");
    assert_eq!(request["params"]["value"], "auto");
}

#[test]
fn acp_select_auto_preserves_fixed_model_and_applies_effort() {
    use super::{AcpBackend, AcpClient, Value, json};
    let reply = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n";
    let mut backend = AcpBackend::Generic(AcpClient::new(reply.as_slice(), Vec::new()));
    let mut options = Some(json!([
        {"type":"select","id":"model","category":"model","currentValue":"qmodel_38max","options":[]},
        {"type":"select","id":"reasoning_effort","category":"model","currentValue":"medium","options":[{"value":"low"}]}
    ]));
    backend
        .sync_selection("s", &mut options, Some("auto"), Some("low"), true)
        .expect("auto");
    assert!(
        backend
            .sync_selection("s", &mut options, Some("unavailable"), None, true)
            .is_err()
    );
    let AcpBackend::Generic(client) = backend else {
        unreachable!()
    };
    let request: Value = serde_json::from_slice(client.writer()).expect("single effort request");
    assert_eq!(
        request["params"],
        json!({"sessionId":"s","configId":"reasoning_effort","value":"low"})
    );
}

#[test]
fn antigravity_selects_only_advertised_effort_variants() {
    use super::{antigravity_variant, json};
    let options = json!([{"options":[{"value":"gemini-3.5-flash-low"},{"value":"gemini-3.5-flash-extra-low"},{"value":"gemini-4-neon-high"}]}]);
    assert_eq!(
        antigravity_variant(Some(&options), "gemini-3.5-flash", "Low").as_deref(),
        Some("gemini-3.5-flash-extra-low")
    );
    assert_eq!(
        antigravity_variant(Some(&options), "gemini-4-neon", "High").as_deref(),
        Some("gemini-4-neon-high")
    );
    assert_eq!(
        antigravity_variant(Some(&options), "gemini-4-neon", "Low"),
        None
    );
}

#[test]
fn acp_select_resolves_grouped_wire_values() {
    use super::{acp_select_value, json};
    let options = json!([{"name":"Group","options":[{"name":"High","value":"high[provider=x]"}]}]);
    assert_eq!(
        acp_select_value(Some(&options), "high").as_deref(),
        Some("high[provider=x]")
    );
    assert_eq!(
        acp_select_value(Some(&options), "HIGH").as_deref(),
        Some("high[provider=x]")
    );
    assert_eq!(acp_select_value(Some(&options), "missing"), None);
    let aliases = json!([{"value":"default"},{"value":"model(provider)"},{"value":"extra-high"}]);
    assert_eq!(
        acp_select_value(Some(&aliases), "auto").as_deref(),
        Some("default")
    );
    assert_eq!(
        acp_select_value(Some(&aliases), "model").as_deref(),
        Some("model(provider)")
    );
    assert_eq!(
        acp_select_value(Some(&aliases), "xhigh").as_deref(),
        Some("extra-high")
    );
}

#[test]
fn devin_selection_requires_advertised_model_and_effort() {
    use super::*;
    let options = json!([
        {"id":"model","type":"select","category":"model","options":[{"group":"family","options":[{"value":"swe-2"}]}]},
        {"id":"thought_level","type":"select","category":"thought_level","options":[{"value":"low"}]}
    ]);
    assert_eq!(
        devin_config_selection(&options, "swe-2", false).ok(),
        Some("model")
    );
    assert_eq!(
        devin_config_selection(&options, "low", true).ok(),
        Some("thought_level")
    );
    assert!(devin_config_selection(&options, "high", true).is_err());
    assert!(devin_config_selection(&options, "other", false).is_err());
}

#[test]
fn acp_cancel_cannot_dispatch_a_stopped_prompt_or_interrupt_its_successor() {
    let mut dispatch = super::AcpDispatch::default();
    dispatch.queued.insert("first".into());
    assert!(!dispatch.cancel("first"));
    dispatch.queued.insert("next".into());
    let stopped = std::sync::atomic::AtomicBool::new(true);
    assert!(!dispatch.begin("first", &stopped));
    assert!(stopped.load(std::sync::atomic::Ordering::Acquire));
    assert!(dispatch.begin("next", &stopped));
    assert!(!stopped.load(std::sync::atomic::Ordering::Acquire));
    assert!(!dispatch.cancel("first"));
    assert!(dispatch.cancel("next"));
}

#[test]
fn opencode_cancel_resolves_pending_requests_only_once() {
    use super::*;
    struct Sink(Mutex<Vec<Value>>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.0).push(event);
        }
    }
    let sink = Sink(Mutex::new(Vec::new()));
    let requests = Mutex::new(HashMap::from([(
        "opencode-perm:one".to_owned(),
        OpenCodePendingRequest {
            kind: OpenCodePendingRequestKind::Permission,
            raw_id: "one".to_owned(),
            session_id: "session".to_owned(),
        },
    )]));
    let ids = lock_unpoisoned(&requests)
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    cancel_opencode_pending_requests(&requests, &sink, "thread", ids.clone());
    cancel_opencode_pending_requests(&requests, &sink, "thread", ids);
    resolve_opencode_request(&requests, &sink, "thread", "opencode-perm:one", "declined");
    assert!(lock_unpoisoned(&requests).is_empty());
    assert_eq!(
        *lock_unpoisoned(&sink.0),
        vec![json!({"type":"request.resolved","threadId":"thread",
            "requestId":"opencode-perm:one","outcome":"cancelled"})]
    );
    lock_unpoisoned(&requests).insert(
        "opencode-form:two".to_owned(),
        OpenCodePendingRequest {
            kind: OpenCodePendingRequestKind::Form,
            raw_id: "two".to_owned(),
            session_id: "session".to_owned(),
        },
    );
    resolve_opencode_request(&requests, &sink, "thread", "opencode-form:two", "answered");
    resolve_opencode_request(&requests, &sink, "thread", "opencode-form:two", "answered");
    assert_eq!(lock_unpoisoned(&sink.0).len(), 2);
}

#[test]
fn opencode_late_completion_cannot_finish_a_newer_turn() {
    let slot = Mutex::new(Some("new".to_owned()));
    let mut active = Some("new".to_owned());
    assert_eq!(finish_opencode_turn(&mut active, &slot, Some("old")), None);
    assert_eq!(
        finish_opencode_turn(&mut active, &slot, None).as_deref(),
        Some("new")
    );
    assert_eq!(finish_opencode_turn(&mut active, &slot, None), None);
}

#[test]
fn opencode_interruption_ends_the_turn_without_a_stop() {
    use super::*;

    let stopped = Mutex::new(VecDeque::new());
    let slot = Mutex::new(Some("declined".to_owned()));
    let mut active = Some("declined".to_owned());
    assert_eq!(
        finish_interrupted_opencode_turn(&mut active, &slot, &stopped).as_deref(),
        Some("declined")
    );
    // The report for a stopped turn must not end the turn that followed it.
    lock_unpoisoned(&stopped).push_back("stopped".to_owned());
    *lock_unpoisoned(&slot) = Some("newer".to_owned());
    active = Some("newer".to_owned());
    assert_eq!(
        finish_interrupted_opencode_turn(&mut active, &slot, &stopped),
        None
    );
    assert_eq!(lock_unpoisoned(&slot).as_deref(), Some("newer"));
}

#[test]
fn opencode_children_are_followed_only_for_this_thread() {
    use super::*;

    let mut children = OpenCodeChildren::default();
    let mut see = |kind: &str, data: Value| children.observe("root", kind, &data);
    see(
        "session.created",
        json!({"sessionID":"child","parentID":"root"}),
    );
    see(
        "session.created",
        json!({"sessionID":"grandchild","parentID":"child"}),
    );
    see(
        "session.created",
        json!({"sessionID":"other","parentID":"someone"}),
    );
    see(
        "session.tool.success",
        json!({"sessionID":"root","metadata":{"sessionID":"resumed"}}),
    );
    see(
        "session.tool.success",
        json!({"sessionID":"other","metadata":{"sessionID":"theirs"}}),
    );
    for session in ["root", "child", "grandchild", "other"] {
        see("session.execution.started", json!({"sessionID":session}));
    }
    see(
        "session.execution.interrupted",
        json!({"sessionID":"grandchild"}),
    );
    for session in ["child", "grandchild", "resumed"] {
        assert!(children.contains(session), "{session}");
    }
    for session in ["root", "other", "theirs"] {
        assert!(!children.contains(session), "{session}");
    }
    assert_eq!(children.running(), ["child"]);
    assert!(opencode_child_request_event("permission.asked"));
    assert!(!opencode_child_request_event("session.text.delta"));
}

#[test]
fn tool_updates_without_a_title_keep_the_row_name() {
    use super::*;
    struct Sink(Mutex<Vec<Value>>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.0).push(event);
        }
    }
    let sink = Sink(Mutex::new(Vec::new()));
    let state = tempfile::tempdir().expect("fixture");
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(state.path())).expect("fixture");
    let terminals = AcpTerminalRegistry::new(Arc::new(execd), ".", None);
    let mut mapper = CanonicalTurnMapper::new("thread");
    for (kind, payload) in [
        (
            "tool_call",
            json!({"title":"Shell","kind":"execute","status":"pending"}),
        ),
        (
            "tool_call_update",
            json!({"title":"git status","status":"in_progress"}),
        ),
        (
            "tool_call_update",
            json!({"kind":"execute","status":"completed"}),
        ),
    ] {
        let tool_call_id = "call".to_owned();
        let kind = if kind == "tool_call" {
            SessionUpdateKind::ToolCall { tool_call_id }
        } else {
            SessionUpdateKind::ToolCallUpdate { tool_call_id }
        };
        let update = SessionUpdate {
            session_id: "session".to_owned(),
            kind,
            payload,
        };
        map_acp_session_update(&update, &mut mapper, &sink, &terminals);
    }
    let names: Vec<_> = lock_unpoisoned(&sink.0)
        .iter()
        .map(|event| event["payload"]["name"].clone())
        .collect();
    assert_eq!(names, ["Shell", "git status", "git status"]);
}

#[test]
fn an_agent_command_without_arguments_runs_as_a_shell_line() {
    use super::*;

    let state = tempfile::tempdir().expect("fixture");
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(state.path())).expect("fixture");
    let cwd = state.path().to_string_lossy().into_owned();
    let terminals = AcpTerminalRegistry::new(Arc::new(execd), cwd, None);
    let run = |command: &str| {
        let id = terminals
            .create(&json!({"command":command}))
            .expect("fixture");
        let exit = terminals.wait_for_exit(&id).expect("fixture");
        let output = terminals.output(&id).expect("fixture")["output"].clone();
        terminals.release(&id).expect("fixture");
        (exit["exitCode"].clone(), output)
    };
    let (exit, output) = run("echo 'one two'; echo three");
    assert_eq!(exit, 0);
    let output = output.as_str().expect("fixture").replace('\r', "");
    assert_eq!(output, "one two\nthree\n");
    assert_eq!(run("git --no-such-option status").0, 129);
}

#[test]
fn opencode_missing_start_requires_output_before_completion() {
    let slot = Mutex::new(Some("new".to_owned()));
    let mut active = None;
    assert_eq!(finish_opencode_turn(&mut active, &slot, None), None);
    assert_eq!(
        observe_opencode_output(&mut active, &slot).as_deref(),
        Some("new")
    );
    assert_eq!(observe_opencode_output(&mut active, &slot), None);
    assert_eq!(
        finish_opencode_turn(&mut active, &slot, None).as_deref(),
        Some("new")
    );
    assert_eq!(finish_opencode_turn(&mut active, &slot, None), None);
}

#[test]
fn wsl_sidecar_relays_only_scoped_configurations() {
    use super::*;

    let original = vec![
        json!({"id":"crossagents", "name":"crossagents", "timeoutMs":600000,
        "transport":{"type":"http", "headers":{"Authorization":"Bearer fixture"}}}),
    ];
    let config = json!({"mcp_servers.poracode_crossagents_fixture": {
        "command":"/mnt/c/relay.exe", "args":["--launch-file", r"C:\temp\poracode-mcp-fixture\mcp.json"]
    }});
    let relay = sidecar_wsl_relay_servers(&original, &config).expect("relay");
    assert_eq!(relay[0]["transport"]["command"], "/mnt/c/relay.exe");
    assert_eq!(relay[0]["timeoutMs"], 600000);
    assert!(!relay[0].to_string().contains("Bearer fixture"));
    assert!(sidecar_wsl_relay_servers(&original, &json!({})).is_err());

    let mut scope = WslSidecarMcp {
        distro: Some("Ubuntu".into()),
        linux_cwd: "/home/fixture".into(),
        relay_path: None,
        grants: Vec::new(),
    };
    assert!(scope.servers("cursor", &[], &[]).expect("empty").is_empty());
    let user = UserMcpServer {
        id: "user".into(),
        name: "user".into(),
        timeout_ms: 30000,
        disabled_tools: Vec::new(),
        approval_mode: None,
        transport: UserMcpTransport::Stdio {
            command: "arbitrary".into(),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: None,
        },
    };
    assert!(scope.servers("cursor", &[user], &[]).is_err());
}

#[test]
fn sidecar_wsl_location_preserves_distribution_and_rejects_conflicts() {
    use super::*;

    let project = json!({"kind":"wsl", "distro":"Ubuntu", "linuxPath":"/home/user/project"});
    let execution = json!({"kind":"wsl", "distro":"ubuntu"});
    let location = sidecar_wsl_location(
        &project,
        &execution,
        r"\\wsl.localhost\Ubuntu\home\user\worktree",
    )
    .expect("matching distribution")
    .expect("WSL location");
    assert_eq!(location.distro, "ubuntu");
    assert_eq!(location.linux_path, "/home/user/worktree");
    assert!(
        sidecar_wsl_location(
            &project,
            &json!({"kind":"wsl", "distro":"Debian"}),
            "/home/user/project"
        )
        .is_err()
    );
    assert!(
        sidecar_wsl_location(&project, &Value::Null, r"\\wsl.localhost\Debian\home\user").is_err()
    );
    for path in [
        "relative",
        "/home/../other",
        "/home//user",
        "/home/user\n",
        r"C:\work",
    ] {
        assert!(sidecar_wsl_location(&project, &Value::Null, path).is_err());
    }
    assert!(
        sidecar_wsl_location(
            &json!({"kind":"wsl", "distro":"-bad", "linuxPath":"/tmp"}),
            &Value::Null,
            "/tmp"
        )
        .is_err()
    );
    assert!(
        sidecar_wsl_location(
            &json!({"kind":"windows", "path":r"C:\work"}),
            &Value::Null,
            r"C:\work"
        )
        .expect("local location")
        .is_none()
    );
    let mapped = sidecar_wsl_location(&Value::Null, &execution, r"C:\work")
        .expect("execution distribution")
        .expect("WSL location");
    assert_eq!(mapped.linux_path, "/mnt/c/work");
    assert!(sidecar_wsl_location(&Value::Null, &execution, "C:").is_err());
}

#[test]
fn sidecar_events_reach_the_host_unchanged_but_for_the_thread() {
    struct Sink(Mutex<Vec<Value>>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.0).push(event);
        }
    }
    let sink = Arc::new(Sink(Mutex::new(Vec::new())));
    let bridge = SidecarBridgeSink::new("host", sink.clone());
    let events = [
        json!({"type":"content.delta","threadId":"foreign","itemId":"r","stream":"reasoning_text","delta":"second","replace":true}),
        json!({"type":"item.updated","itemId":"call","payload":{"result":{"text":"ok"},"status":"success"}}),
        json!({"type":"usage.spent","usage":{"counterKind":"per-call","counter":7,"scopeId":"scope","epoch":0,"sampleId":"sample"}}),
        json!({"type":"context.updated","usage":{"usedTokens":7,"maxTokens":100}}),
    ];
    for event in &events {
        bridge.on_runtime_event("s", event.clone());
    }
    for malformed in [
        json!({"itemId":"untyped"}),
        json!({"type":"usage.spent","usage":{"counterKind":"other","counter":7,"scopeId":"scope","epoch":0,"sampleId":"sample"}}),
        json!({"type":"context.updated","usage":{"usedTokens":7,"maxTokens":0}}),
        json!({"type":"warning","message":""}),
    ] {
        bridge.on_runtime_event("s", malformed);
    }
    let expected: Vec<Value> = events
        .into_iter()
        .map(|mut event| {
            event["threadId"] = json!("host");
            event
        })
        .collect();
    assert_eq!(*lock_unpoisoned(&sink.0), expected);
}

#[test]
fn restricted_codex_disables_inherited_servers_and_plugins() {
    let config = restricted_codex_overrides(&json!({"config": {
        "mcp_servers": {"local": {"command": "fixture"}, "remote": {"url": "https://example.test"}},
        "plugins": {"example@local": {"enabled": true}}
    }}))
    .expect("overrides");
    assert_eq!(config["mcp_servers.local"]["enabled"], false);
    assert_eq!(config["mcp_servers.remote"]["enabled"], false);
    assert_eq!(config["plugins.example@local"]["enabled"], false);
    assert_eq!(config["features.apps"], false);
    assert_eq!(config["features.plugins"], false);
    assert!(
        restricted_codex_overrides(&json!({"config": {"mcp_servers": {}, "plugins": {}}})).is_ok()
    );
}

#[test]
fn restricted_codex_rejects_unverifiable_config() {
    for response in [
        json!({}),
        json!({"config": {}}),
        json!({"config": {"mcp_servers": []}}),
        json!({"config": {"mcp_servers": {"name.with.dot": {}}}}),
        json!({"config": {"mcp_servers": {"name": null}}}),
        json!({"config": {"mcp_servers": {}, "plugins": ["invalid"]}}),
        json!({"config": {"mcp_servers": {}, "plugins": {"bad.name": {}}}}),
    ] {
        assert!(restricted_codex_overrides(&response).is_err());
    }
}

use super::*;
use crate::socket::PrivateClone as _;

#[test]
fn codex_initial_text_and_mcp_search_payloads_are_preserved() {
    use poracode_supervisor::codex_client::{CodexItem, CodexItemKind};
    struct Sink(Mutex<Vec<Value>>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.0).push(event);
        }
    }
    let sink = Sink(Mutex::new(Vec::new()));
    let mut mapper = CanonicalTurnMapper::new("host");
    let item = |id: &str, raw: Value| CodexItem {
        id: id.into(),
        kind: CodexItemKind::Other {
            item_type: raw["type"].as_str().unwrap_or_default().into(),
        },
        raw,
    };
    let mut notify =
        |notification| map_codex_notification(&notification, "remote", "turn", &mut mapper, &sink);
    notify(CodexNotification::ItemStarted {
        thread_id: "remote".into(),
        turn_id: "turn".into(),
        item: item("a", json!({"type":"agentMessage","text":"Hello"})),
    });
    notify(CodexNotification::AgentMessageDelta {
        thread_id: "remote".into(),
        turn_id: "turn".into(),
        item_id: "a".into(),
        delta: " world".into(),
    });
    notify(CodexNotification::ItemCompleted {
        thread_id: "remote".into(),
        turn_id: "turn".into(),
        item: item("a", json!({"type":"agentMessage","text":"Hello world"})),
    });
    notify(CodexNotification::ItemStarted {
        thread_id: "remote".into(),
        turn_id: "turn".into(),
        item: item(
            "m",
            json!({"type":"mcpToolCall","server":"codex_apps","tool":"app.lookup","arguments":{"id":1}}),
        ),
    });
    notify(CodexNotification::ItemCompleted {
        thread_id: "remote".into(),
        turn_id: "turn".into(),
        item: item(
            "m",
            json!({"type":"mcpToolCall","server":"codex_apps","tool":"app.lookup","result":{"ok":true},"status":"completed"}),
        ),
    });
    notify(CodexNotification::ItemCompleted {
        thread_id: "remote".into(),
        turn_id: "turn".into(),
        item: item(
            "w",
            json!({"type":"webSearch","query":"fallback","action":{"type":"search","queries":["one","two"]},"status":"completed"}),
        ),
    });
    let events = lock_unpoisoned(&sink.0);
    let text: String = events
        .iter()
        .filter(|e| e["type"] == "content.delta")
        .filter_map(|e| e["delta"].as_str())
        .collect();
    assert_eq!(text, "Hello world");
    let mcp = events
        .iter()
        .find(|e| e["itemType"] == "mcp_tool_call")
        .expect("MCP start");
    assert_eq!(mcp["payload"]["name"], "mcp__app__lookup");
    assert_eq!(mcp["payload"]["serverId"], "app");
    assert_eq!(mcp["payload"]["args"]["id"], 1);
    assert!(events.iter().any(|e| e["payload"]["result"]["ok"] == true));
    let web = events
        .iter()
        .find(|e| e["itemType"] == "web_search")
        .expect("web start");
    assert_eq!(web["payload"]["query"], "one · two");
    assert_eq!(web["payload"]["action"], "search");
}

#[test]
fn codex_typed_items_keep_streams_and_completion_fallbacks_separate() {
    use poracode_supervisor::codex_client::{CodexItem, CodexItemKind};
    struct Sink(Mutex<Vec<Value>>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.0).push(event);
        }
    }
    let sink = Sink(Mutex::new(Vec::new()));
    let mut mapper = CanonicalTurnMapper::new("host");
    let item = |id: &str, raw: Value| CodexItem {
        id: id.into(),
        kind: CodexItemKind::Other {
            item_type: raw["type"].as_str().unwrap_or_default().into(),
        },
        raw,
    };
    let mut notify =
        |notification| map_codex_notification(&notification, "remote", "turn", &mut mapper, &sink);
    notify(CodexNotification::ItemStarted {
        thread_id: "remote".into(),
        turn_id: "turn".into(),
        item: item(
            "cmd",
            json!({"type":"commandExecution","command":"pwd","cwd":"/tmp"}),
        ),
    });
    notify(CodexNotification::Other {
        method: "item/commandExecution/outputDelta".into(),
        params: json!({"threadId":"remote","itemId":"cmd","delta":"/tmp"}),
    });
    notify(CodexNotification::ItemCompleted {
        thread_id: "remote".into(),
        turn_id: "turn".into(),
        item: item(
            "cmd",
            json!({"type":"commandExecution","command":"pwd","aggregatedOutput":"/tmp","status":"completed"}),
        ),
    });
    notify(CodexNotification::AgentMessageDelta {
        thread_id: "remote".into(),
        turn_id: "turn".into(),
        item_id: "a".into(),
        delta: "first".into(),
    });
    notify(CodexNotification::ItemCompleted {
        thread_id: "remote".into(),
        turn_id: "turn".into(),
        item: item("a", json!({"type":"agentMessage","text":"first"})),
    });
    notify(CodexNotification::ItemCompleted {
        thread_id: "remote".into(),
        turn_id: "turn".into(),
        item: item("b", json!({"type":"agentMessage","text":"second"})),
    });
    notify(CodexNotification::ItemCompleted {
        thread_id: "remote".into(),
        turn_id: "turn".into(),
        item: item(
            "file",
            json!({"type":"fileChange","changes":[{"path":"a.rs","kind":"add"}],"status":"completed"}),
        ),
    });
    notify(CodexNotification::Error {
        thread_id: "remote".into(),
        turn_id: "turn".into(),
        message: "retry".into(),
        error: json!({"message":"retry"}),
        will_retry: true,
    });
    notify(CodexNotification::Error {
        thread_id: "remote".into(),
        turn_id: "turn".into(),
        message: "expired".into(),
        error: json!({"codexErrorInfo":"unauthorized"}),
        will_retry: false,
    });
    let events = lock_unpoisoned(&sink.0);
    assert_eq!(
        events.last(),
        Some(
            &json!({"type":"error","threadId":"host","message":"expired","reason":"auth_required"})
        )
    );
    let starts: Vec<_> = events
        .iter()
        .filter(|e| e["type"] == "item.started")
        .collect();
    assert_eq!(starts.len(), 4);
    assert_eq!(starts[0]["itemType"], "command_execution");
    assert_eq!(starts[0]["payload"]["command"], "pwd");
    assert_eq!(starts[3]["itemType"], "file_change");
    assert_eq!(starts[3]["payload"]["path"], "a.rs");
    assert_eq!(starts[3]["payload"]["changeKind"], "create");
    let deltas: Vec<_> = events
        .iter()
        .filter(|e| e["type"] == "content.delta")
        .collect();
    assert_eq!(deltas.len(), 3);
    assert_eq!(deltas[0]["stream"], "command_output");
    assert_eq!(deltas[1]["delta"], "first");
    assert_eq!(deltas[2]["delta"], "second");
    assert!(events.iter().any(|e| e["type"] == "warning"));
}

#[test]
fn codex_segments_preserve_structured_inputs_and_plain_text() {
    let segments = json!([
        {"kind":"text","content":"Review "},
        {"kind":"attachment","path":"C:\\shots\\image.PNG"},
        {"kind":"file","path":"/src/main.rs"},
        {"kind":"skill","name":"review","path":"/skills/review/SKILL.md"},
        {"kind":"mcp","name":"Browser"}
    ]);
    assert_eq!(
        codex_segment_inputs("flattened", Some(&segments)),
        vec![
            CodexInput::Raw(json!({"type":"localImage","path":"C:\\shots\\image.PNG"})),
            CodexInput::Raw(json!({"type":"mention","path":"/src/main.rs","name":"main.rs"})),
            CodexInput::Raw(
                json!({"type":"skill","name":"review","path":"/skills/review/SKILL.md"})
            ),
            CodexInput::text("Review @Browser"),
        ]
    );
    assert_eq!(
        codex_segment_inputs("hello", None),
        vec![CodexInput::text("hello")]
    );
    assert_eq!(
        codex_segment_inputs("@file", Some(&json!([{"kind":"file","path":"/file"}]))),
        vec![
            CodexInput::Raw(json!({"type":"mention","path":"/file","name":"file"})),
            CodexInput::text("@file")
        ]
    );
    assert_eq!(
        codex_segment_inputs(
            "  original @file  ",
            Some(&json!([{"kind":"file","path":"/file"},{"kind":"text","content":"different"}]))
        ),
        vec![
            CodexInput::Raw(json!({"type":"mention","path":"/file","name":"file"})),
            CodexInput::text("  original @file  ")
        ]
    );
    assert_eq!(
        codex_segment_inputs(
            "flattened",
            Some(&json!([
                {"kind":"skill","name":"review","path":"/skill"},
                {"kind":"file","path":"/file"},
                {"kind":"text","content":"  See "},
                {"kind":"diff_comment","path":"src/a.rs","side":"old","lineNumber":3,"staged":true,"body":"  fix this  "},
                {"kind":"skill","name":"other","invocation":"$other"},
                {"kind":"mcp","name":"Browser"}
            ]))
        ),
        vec![
            CodexInput::Raw(json!({"type":"skill","name":"review","path":"/skill"})),
            CodexInput::Raw(json!({"type":"mention","path":"/file","name":"file"})),
            CodexInput::text("See Review comment on src/a.rs:-3 (staged):\nfix this$other@Browser")
        ]
    );
}

#[test]
fn codex_resume_falls_back_only_for_a_missing_thread() {
    use poracode_supervisor::codex_client::CodexClientError;

    let rpc = |code, message: &str| CodexClientError::Rpc {
        code,
        message: message.to_owned(),
        data: None,
    };
    for message in [
        "thread not found",
        "thread not found: abc",
        "thread abc not found",
        "thread abc does not exist",
        "unknown thread: abc",
        "missing thread: abc",
        "no rollout found for thread id abc",
    ] {
        assert!(is_missing_codex_thread(&rpc(-32600, message), "abc"));
    }
    for message in [
        "failed to acquire thread writer lock: thread abc already has an active writer",
        "permission denied: thread not found",
        "file not found",
        "thread not found: other",
        "connection closed: thread not found",
    ] {
        assert!(!is_missing_codex_thread(&rpc(-32600, message), "abc"));
    }
    assert!(!is_missing_codex_thread(
        &rpc(-32603, "thread not found"),
        "abc"
    ));
    assert!(!is_missing_codex_thread(&CodexClientError::Closed, "abc"));
}

#[test]
#[allow(clippy::unwrap_used)]
fn codex_wsl_environment_keeps_host_credentials_out() {
    let env = BTreeMap::from([
        ("OPENAI_API_KEY".into(), "private-key".into()),
        ("WSLENV".into(), "TOKEN".into()),
        ("TOKEN".into(), "private".into()),
        ("LANG".into(), "en_US.UTF-8".into()),
        ("PORACODE_PROJECT_ROOT".into(), "/src/acme app".into()),
    ]);
    assert_eq!(
        codex_wsl_env(&env).unwrap(),
        BTreeMap::from([
            ("LANG".into(), "en_US.UTF-8".into()),
            ("PORACODE_PROJECT_ROOT".into(), "/src/acme app".into()),
        ])
    );
    let profile = BTreeMap::from([
        ("CODEX_HOME".into(), "/home/me/.codex work".into()),
        ("OPENAI_API_KEY".into(), "private-key".into()),
        ("CODEX_OAUTH_TOKEN".into(), "private-token".into()),
    ]);
    let carried = codex_wsl_env(&profile).unwrap();
    assert_eq!(carried["CODEX_HOME"], "/home/me/.codex work");
    for key in [
        "OPENAI_API_KEY",
        "CODEX_API_KEY",
        "CODEX_ACCESS_TOKEN",
        "CODEX_OAUTH_TOKEN",
    ] {
        assert_eq!(carried[key], "", "{key}");
    }
    for home in [
        "",
        "~/profile",
        "C:\\Users\\me\\profile",
        "/mnt/c/profile",
        "/mnt/C/profile",
        "/mnt//c/profile",
        "//server/share",
        "/home/../profile",
        "/home/me/\0profile",
    ] {
        let env = BTreeMap::from([("CODEX_HOME".into(), home.to_owned())]);
        assert!(codex_wsl_env(&env).is_err(), "{home:?}");
    }
    let locale = BTreeMap::from([("LANG".into(), "en_US;echo bad".into())]);
    assert!(codex_wsl_env(&locale).is_err());
}

#[test]
#[allow(clippy::expect_used, clippy::unwrap_used)]
fn codex_context_matches_composer_presets_and_custom_sizes() {
    for (raw, expected) in [
        ("272k", 272_000),
        ("1M", 1_000_000),
        ("1.25 m", 1_250_000),
        ("32,768", 32_768),
        ("1k", 1_000),
        ("10m", 10_000_000),
    ] {
        assert_eq!(codex_context_tokens(raw), Some(expected));
    }
    for invalid in ["", "0", "999", "11m", "1e6", ".4m", "1.k"] {
        assert_eq!(codex_context_tokens(invalid), None);
    }
    let settings = CodexPromptSettings::new(
        &json!({"approvalPolicy":"never","approvalsReviewer":"guardian_subagent","effort":"low"}),
    );
    let params = settings.resume_params("id", "/work");
    assert_eq!(params.approvals_reviewer.as_deref(), Some("user"));
    let overrides = params.config.expect("context and reasoning");
    assert_eq!(overrides["model_context_window"], 400_000);
    assert_eq!(overrides["model_auto_compact_token_limit"], 380_000);
    assert_eq!(overrides["model_reasoning_effort"], "low");
}

#[test]
fn sidecar_turns_apply_current_policy_without_forwarding_private_fields() {
    let launch = json!({"model":"alias","contextSize":"128k"});
    let latest = json!({"model":"new","fast":true,"thinking":false,"workflows":true,"mode":"plan","approvalPolicy":"never","env":{"SECRET":"private"}});
    assert_eq!(
        sidecar_turn_settings(&latest, &launch, true),
        json!({"model":"alias","contextSize":"128k","thinking":false,"workflows":true,"mode":"plan","approvalPolicy":"never"})
    );
    assert_eq!(
        sidecar_turn_settings(&latest, &launch, false),
        json!({"model":"new","fast":true,"thinking":false,"workflows":true,"mode":"plan","approvalPolicy":"never"})
    );
}

#[test]
fn codex_local_profile_pins_settings_across_context_changes() {
    let mut settings = CodexPromptSettings::new(&json!({
        "model":"cloud", "effort":"high", "fast":true, "contextSize":"1m",
        "approvalPolicy":"never","mode":"plan"
    }));
    settings.pin_local(&json!({"model":"alias","contextLength":32768}));
    assert_eq!(settings.turn["model"], "alias");
    assert_eq!(
        settings.turn["collaborationMode"]["settings"]["model"],
        "alias"
    );
    assert_eq!(settings.turn["collaborationMode"]["mode"], "plan");
    assert_eq!(
        settings.turn["collaborationMode"]["settings"]["reasoning_effort"],
        "medium"
    );
    assert_eq!(settings.turn["approvalPolicy"], "never");
    assert!(settings.turn.get("effort").is_none());
    assert!(settings.turn["serviceTier"].is_null());
    assert_eq!(settings.window, Some(32768));
}

#[test]
fn codex_local_profile_without_a_context_length_keeps_the_server_window() {
    let mut settings = CodexPromptSettings::new(&json!({"model":"cloud", "contextSize":"1m"}));
    settings.pin_local(&json!({"model":"alias"}));
    let overrides = settings
        .resume_params("thread", "/repo")
        .config
        .expect("overrides");
    assert!(overrides.get("model_context_window").is_none());
    assert!(overrides.get("model_auto_compact_token_limit").is_none());
}

#[test]
fn codex_turn_settings_follow_current_permissions_mode_and_tier() {
    let plan = codex_turn_settings(
        &json!({"model":"gpt-6.1-terra","mode":"plan","effort":"low",
        "approvalPolicy":"never","approvalsReviewer":"guardian_subagent","sandboxMode":"read-only","fast":false}),
    );
    assert_eq!(plan["collaborationMode"]["mode"], "plan");
    assert_eq!(
        plan["collaborationMode"]["settings"]["reasoning_effort"],
        "low"
    );
    assert_eq!(plan["sandboxPolicy"]["type"], "readOnly");
    assert_eq!(plan["approvalsReviewer"], "user");
    assert_eq!(plan.get("serviceTier"), Some(&Value::Null));
    let next = codex_turn_settings(
        &json!({"model":"other","sandboxMode":"workspace-write","fast":true,
        "approvalPolicy":"on-request","approvalsReviewer":"guardian_subagent"}),
    );
    assert_eq!(next["collaborationMode"]["mode"], "default");
    assert_eq!(
        next["collaborationMode"]["settings"]["reasoning_effort"],
        "medium"
    );
    assert!(next.get("effort").is_none());
    assert_eq!(next["approvalsReviewer"], "guardian_subagent");
    assert_eq!(next["sandboxPolicy"]["type"], "workspaceWrite");
    assert_eq!(next["serviceTier"], "fast");
}

#[test]
#[allow(clippy::expect_used, clippy::unwrap_used)]
fn opencode_goal_file_is_shared_and_released_after_last_subscription() {
    let dir = tempfile::TempDir::new().expect("tempdir");
    let path = dir.path().join("goals.json");
    let replacement = dir.path().join("replacement.json");
    std::fs::write(
        &path,
        br#"{"version":3,"goals":{"one":{"objective":"First"},"two":{"objective":"Second"}}}"#,
    )
    .expect("initial state");
    let (wake_one, changes_one) = mpsc::sync_channel(1);
    let (wake_two, changes_two) = mpsc::sync_channel(1);
    let one = opencode_goal_subscribe(&path, wake_one).expect("first subscription");
    let two = opencode_goal_subscribe(&path, wake_two).expect("second subscription");
    assert!(Arc::ptr_eq(&one.file, &two.file));
    let weak = Arc::downgrade(&one.file);
    assert_eq!(one.goal("one").expect("first")["objective"], "First");
    assert_eq!(two.goal("two").expect("second")["objective"], "Second");
    std::fs::write(
        &replacement,
        br#"{"version":3,"goals":{"one":{"objective":"Updated"},"two":{"objective":"Second"}}}"#,
    )
    .expect("replacement");
    std::fs::rename(&replacement, &path).expect("replace");
    let deadline = Instant::now() + Duration::from_secs(5);
    for (changes, subscription) in [(&changes_one, &one), (&changes_two, &two)] {
        loop {
            changes
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("change");
            if subscription
                .goal("one")
                .is_some_and(|goal| goal["objective"] == "Updated")
            {
                break;
            }
        }
    }
    assert_eq!(two.goal("two").expect("second")["objective"], "Second");
    std::fs::write(&replacement, b"{").expect("invalid replacement");
    std::fs::rename(&replacement, &path).expect("replace with invalid JSON");
    let _ = changes_one.recv_timeout(Duration::from_millis(500));
    assert_eq!(one.goal("one").expect("retained")["objective"], "Updated");
    std::fs::remove_file(&path).expect("delete");
    let deadline = Instant::now() + Duration::from_secs(5);
    for (changes, subscription) in [(&changes_one, &one), (&changes_two, &two)] {
        loop {
            changes
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("deletion");
            if subscription.goal("one").is_some_and(|goal| goal.is_null()) {
                break;
            }
        }
    }
    assert!(two.goal("two").expect("cleared").is_null());
    drop(one);
    assert_eq!(lock_unpoisoned(&two.file.state).listeners.len(), 1);
    drop(two);
    let deadline = Instant::now() + Duration::from_secs(5);
    while weak.strong_count() != 0 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    assert!(weak.upgrade().is_none());
}

#[test]
#[allow(clippy::expect_used, clippy::unwrap_used)]
fn opencode_goal_file_follows_replaced_parent() {
    let root = tempfile::tempdir().unwrap();
    let parent = root.path().join("current");
    let path = parent.join("goals.json");
    std::fs::create_dir(&parent).unwrap();
    std::fs::write(&path, br#"{"version":3,"goals":{}}"#).unwrap();
    let (wake, changes) = mpsc::sync_channel(1);
    let subscription = opencode_goal_subscribe(&path, wake).unwrap();
    std::fs::rename(&parent, root.path().join("previous")).unwrap();
    std::fs::create_dir(&parent).unwrap();
    for objective in ["first", "second"] {
        let data = json!({"version":3,"goals":{"one":{"objective":objective}}});
        std::fs::write(&path, data.to_string()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !subscription
            .goal("one")
            .is_some_and(|goal| goal["objective"] == objective)
        {
            changes
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap();
        }
    }
}

#[test]
#[allow(clippy::expect_used, clippy::unwrap_used)]
fn opencode_goal_monitor_watches_atomic_replacements_and_stops() {
    use std::fs;

    struct Sink(mpsc::Sender<Value>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            let _ = self.0.send(event);
        }
    }

    let dir = tempfile::TempDir::new().expect("tempdir");
    let path = dir.path().join("goals.json");
    let replacement = dir.path().join("goals.tmp");
    let write_state = |objective: &str, updated: u64| {
        let state = json!({"version":3,"goals":{
            "session":{"id":"g","sessionID":"session","objective":objective,"status":"active","updatedAt":updated},
            "other":{"id":"other","sessionID":"other","objective":"Other","status":"active","updatedAt":updated}
        }});
        fs::write(&replacement, serde_json::to_vec(&state).expect("encode")).expect("write");
        fs::rename(&replacement, &path).expect("replace");
    };
    write_state("Initial", 1);
    let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("listen");
    let address = listener.local_addr().expect("address");
    let server = thread::spawn(move || {
        for _ in 0..3 {
            let (mut stream, _) = listener.accept().expect("accept");
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .expect("timeout");
            let mut reader = BufReader::new(stream.try_clone_private().expect("clone"));
            let mut line = String::new();
            reader.read_line(&mut line).expect("request");
            let body = if line.starts_with("GET /api/command?") {
                r#"{"data":[{"name":"goal"},{"name":"pause_goal"}]}"#
            } else if line.starts_with("GET /api/config?") {
                r#"[{"type":"document","info":{"plugins":[{"package":"@prevalentware/opencode-goal-plugin"}]}}]"#
            } else {
                assert!(line.starts_with("POST /api/rpc/opencode.goal/get?"));
                r#"{"output":null}"#
            };
            let mut length = 0;
            loop {
                line.clear();
                assert_ne!(reader.read_line(&mut line).expect("header"), 0);
                if line == "\r\n" {
                    break;
                }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse::<usize>().expect("length");
                }
            }
            reader.read_exact(&mut vec![0; length]).expect("body");
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .expect("response");
        }
    });
    let config = ProviderSessionConfig::new("opencode", "thread", dir.path().to_string_lossy())
        .with_env("OPENCODE_GOAL_STATE_PATH", path.to_string_lossy());
    let (events_tx, events_rx) = mpsc::channel();
    let (wake, changes) = mpsc::sync_channel(1);
    let stopped = Arc::new(AtomicBool::new(false));
    let goals = Arc::new(Mutex::new(OpenCodeGoals::default()));
    let signal = Arc::new(Condvar::new());
    let monitor_stopped = Arc::clone(&stopped);
    let monitor_wake = wake.clone();
    let monitor = thread::spawn(move || {
        opencode_goal_monitor(
            Arc::new(OpenCodeClient::new(address)),
            config,
            "session".into(),
            goals,
            signal,
            Arc::new(Sink(events_tx)),
            (monitor_stopped, monitor_wake, changes),
        )
    });
    let wait_for = |objective: &str| {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let event = events_rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("goal event");
            assert_eq!(event["threadId"], "thread");
            assert_ne!(event["payload"]["providerThreadId"], "other");
            if event["payload"]["objective"] == objective {
                break;
            }
        }
    };
    wait_for("Initial");
    write_state("Updated", 2);
    wait_for("Updated");
    fs::write(&replacement, br#"{"version":3,"goals":{}}"#).expect("write clear");
    fs::rename(&replacement, &path).expect("replace clear");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let event = events_rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .expect("clear event");
        assert_eq!(event["threadId"], "thread");
        if event["payload"]["action"] == "cleared" {
            break;
        }
    }
    stopped.store(true, Ordering::Release);
    let _ = wake.try_send(());
    monitor.join().expect("monitor");
    server.join().expect("server");
}

#[test]
fn opencode_goal_controls_use_discovered_source_and_commands() {
    let mut goals = OpenCodeGoals::default();
    let commands = json!({"data":[{"name":"goal"},{"name":"custom-goal"},{"name":"pause_goal"}]});
    let config = json!([{"type":"document","info":{"plugins":[{
        "package":"@prevalentware/opencode-goal-plugin","options":{"command_name":"custom-goal"}
    }]}}]);
    goals.discover(&commands, &config);
    assert!(goals.command("pause", None).is_err());
    goals.source = Some(OpenCodeGoalSource::Plugin);
    goals.item_id = Some("goal".into());
    assert_eq!(
        goals.command("pause", None),
        Ok(("pause_goal".into(), "".into()))
    );
    assert_eq!(
        goals.command("edit", Some("new")),
        Ok(("custom-goal".into(), "edit new".into()))
    );
    assert_eq!(
        goals.command("resume", None),
        Ok(("custom-goal".into(), "resume".into()))
    );
    goals.source = Some(OpenCodeGoalSource::Native);
    assert_eq!(
        goals.command("pause", None),
        Ok(("goal".into(), "pause".into()))
    );
    assert!(goals.command("edit", Some("new")).is_err());
    goals.source = Some(OpenCodeGoalSource::Plugin);
    goals.discover(
        &commands,
        &json!([{"type":"document","info":{"plugins":[{
            "package":"@prevalentware/opencode-goal-plugin","options":{"register_command":false}
        }]}}]),
    );
    assert!(goals.command("clear", None).is_err());
}

#[test]
fn opencode_goal_projection_keeps_owner_and_session_separate() {
    #[derive(Default)]
    struct Sink(Mutex<Vec<Value>>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.0).push(event);
        }
    }
    let sink = Sink::default();
    let mut goals = OpenCodeGoals {
        native_command: true,
        ..Default::default()
    };
    let goal =
        json!({"id":"g","sessionID":"s","objective":"Ship","status":"active","updatedAt":10});
    goals.project(OpenCodeGoalSource::Native, &goal, "other", "thread", &sink);
    assert!(lock_unpoisoned(&sink.0).is_empty());
    goals.project(OpenCodeGoalSource::Native, &goal, "s", "thread", &sink);
    let count = lock_unpoisoned(&sink.0).len();
    assert_eq!(count, 2);
    goals.project(
        OpenCodeGoalSource::Plugin,
        &Value::Null,
        "s",
        "thread",
        &sink,
    );
    assert_eq!(lock_unpoisoned(&sink.0).len(), count);
    goals.project(
        OpenCodeGoalSource::Native,
        &Value::Null,
        "s",
        "thread",
        &sink,
    );
    assert!(goals.source == Some(OpenCodeGoalSource::Native));
    assert!(goals.command("clear", None).is_err());
    assert_eq!(
        lock_unpoisoned(&sink.0)[count]["payload"]["action"],
        "cleared"
    );
}

#[test]
fn opencode_goal_reflection_requires_a_new_matching_owner_update() {
    let mut goals = OpenCodeGoals {
        source: Some(OpenCodeGoalSource::Native),
        fingerprint: Some(json!({"status":"active","objective":"Ship"})),
        revision: 2,
        ..Default::default()
    };
    assert!(!goals.reflected(OpenCodeGoalSource::Native, 2, "resume", None));
    assert!(!goals.reflected(OpenCodeGoalSource::Plugin, 1, "resume", None));
    assert!(goals.reflected(OpenCodeGoalSource::Native, 1, "resume", None));
    assert!(!goals.reflected(OpenCodeGoalSource::Native, 1, "edit", Some("Other")));
    goals.fingerprint = Some(json!({"status":"budget_limited"}));
    assert!(goals.reflected(OpenCodeGoalSource::Native, 1, "pause", None));
    goals.fingerprint = Some(json!({"action":"cleared"}));
    assert!(goals.reflected(OpenCodeGoalSource::Native, 1, "clear", None));
}

#[test]
fn muse_goal_controls_use_session_commands() {
    for action in ["edit", "pause", "resume", "clear"] {
        let objective = (action == "edit").then_some("Ship");
        let (method, params) =
            muse_goal_request("session", action, objective).expect("goal request");
        assert_eq!(method, format!("goal/{action}"));
        assert_eq!(params["sessionId"], "session");
        assert!(
            params["commandId"]
                .as_str()
                .is_some_and(|id| !id.is_empty())
        );
        assert_eq!(params.get("objective").and_then(Value::as_str), objective);
    }
    assert!(muse_goal_request("session", "edit", None).is_err());
    assert!(muse_goal_request("session", "unknown", None).is_err());
}

#[test]
fn muse_goal_notifications_preserve_identity_and_clear() {
    #[derive(Default)]
    struct Sink(Mutex<Vec<Value>>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.0).push(event);
        }
    }
    let sink = Sink::default();
    let mut mapper = CanonicalTurnMapper::new("thread");
    map_muse_goal(
        &json!({"goal":{"objective":"Ship","status":"active","createdAt":1}}),
        &mut mapper,
        &sink,
    );
    map_muse_goal(
        &json!({"goal":{"objective":"Ship more","status":"paused","createdAt":1}}),
        &mut mapper,
        &sink,
    );
    map_muse_goal(&json!({"goal":null}), &mut mapper, &sink);
    let events = lock_unpoisoned(&sink.0);
    assert_eq!(events.len(), 6);
    assert_eq!(events[0]["type"], "item.started");
    assert_eq!(events[2]["itemId"], events[0]["itemId"]);
    assert_eq!(events[2]["payload"]["status"], "paused");
    assert_eq!(events[4]["payload"]["action"], "cleared");
}

#[test]
fn custom_mcp_translation_scopes_headers_and_preserves_stdio() {
    let http = UserMcpServer {
        id: "http-id".to_owned(),
        name: "example.tools".to_owned(),
        timeout_ms: 1501,
        disabled_tools: Vec::new(),
        approval_mode: Some(super::super::user_mcp::McpApprovalMode::Approve),
        transport: UserMcpTransport::Http {
            url: "https://example.test/mcp".to_owned(),
            headers: BTreeMap::from([
                (
                    "Authorization".to_owned(),
                    "Bearer fixture-secret".to_owned(),
                ),
                ("X-Api-Key".to_owned(), "fixture-key".to_owned()),
            ]),
        },
    };
    let stdio = UserMcpServer {
        id: "stdio-id".to_owned(),
        name: "local".to_owned(),
        timeout_ms: 30_000,
        disabled_tools: Vec::new(),
        approval_mode: None,
        transport: UserMcpTransport::Stdio {
            command: "fixture".to_owned(),
            args: vec!["literal;argument".to_owned()],
            env: BTreeMap::from([("KEY".to_owned(), "value".to_owned())]),
            cwd: Some("/work".to_owned()),
        },
    };
    let (config, env) =
        codex_user_mcp_config(&[http.clone(), stdio.clone()]).expect("Codex config");
    let config = config.expect("overrides");
    let entries = config.as_object().expect("entries");
    assert_eq!(entries.len(), 2);
    assert!(
        entries
            .keys()
            .all(|key| key.starts_with("mcp_servers.poracode_"))
    );
    let http_config = entries
        .values()
        .find(|entry| entry.get("url").is_some())
        .expect("HTTP");
    assert_eq!(http_config["tool_timeout_sec"], 2);
    assert_eq!(http_config["default_tools_approval_mode"], "approve");
    assert!(env.keys().all(|key| key.ends_with("_TOKEN")));
    assert_eq!(
        env.get(
            http_config["bearer_token_env_var"]
                .as_str()
                .expect("bearer")
        )
        .map(String::as_str),
        Some("fixture-secret")
    );
    assert!(!config.to_string().contains("fixture-secret"));
    assert!(!config.to_string().contains("fixture-key"));
    let stdio_config = entries
        .values()
        .find(|entry| entry.get("command").is_some())
        .expect("stdio");
    assert_eq!(stdio_config["cwd"], "/work");
    assert!(stdio_config.get("default_tools_approval_mode").is_none());
    assert_eq!(stdio_config["args"][0], "literal;argument");
    assert!(acp_user_mcp_servers(&[stdio]).is_err());
    assert!(
        matches!(acp_user_mcp_servers(&[http]).expect("ACP").as_slice(), [McpServer::Http { name, .. }] if name == "example_tools_ee27e082")
    );
}

#[test]
fn codex_knows_saved_and_built_in_servers_by_their_names() {
    let user = |id: &str, name: &str| UserMcpServer {
        id: id.to_owned(),
        name: name.to_owned(),
        timeout_ms: 30_000,
        disabled_tools: Vec::new(),
        approval_mode: None,
        transport: UserMcpTransport::Http {
            url: format!("https://example.test/{id}"),
            headers: BTreeMap::new(),
        },
    };
    let users = [user("1", "issue-tracker"), user("2", "docs")];
    let builtin = McpServer::Http {
        name: "computer_use".to_owned(),
        url: "http://127.0.0.1:1234/mcp".to_owned(),
        headers: vec![poracode_supervisor::acp_client::HttpHeader {
            name: "Authorization".to_owned(),
            value: "Bearer fixture-token".to_owned(),
        }],
    };
    let (mut config, _) =
        codex_builtin_mcp_config(&[builtin], Some("/trusted/relay"), &mut Vec::new())
            .expect("built-in");
    apply_codex_mcp(
        &mut config,
        &codex_user_mcp_config(&users).expect("users").0,
    );
    let own = codex_own_servers(&json!({"config":{"mcp_servers":{"docs":{"command":"docs"}}}}))
        .expect("own servers");
    use_codex_names(&mut config, &users, &own);

    let config = config.expect("config");
    let entries = config.as_object().expect("entries");
    assert_eq!(
        entries["mcp_servers.issue-tracker"]["url"],
        "https://example.test/1"
    );
    assert_eq!(
        entries["mcp_servers.computer_use"]["command"],
        "/trusted/relay"
    );
    // Codex has a server of this name: one of them runs, and under a name of its own.
    assert_eq!(entries["mcp_servers.docs"], json!({"enabled": false}));
    let aliases: Vec<_> = entries
        .keys()
        .filter(|key| key.starts_with("mcp_servers.poracode_"))
        .collect();
    assert_eq!(aliases.len(), 1, "{aliases:?}");
    assert_eq!(entries[aliases[0]]["url"], "https://example.test/2");
    assert!(codex_own_servers(&json!({})).is_none());
}

#[test]
fn custom_mcp_rejects_unsupported_restrictions() {
    let server = UserMcpServer {
        id: "id".to_owned(),
        name: "test".to_owned(),
        timeout_ms: 30_000,
        disabled_tools: vec!["danger".to_owned()],
        approval_mode: None,
        transport: UserMcpTransport::Http {
            url: "https://example.test/mcp".to_owned(),
            headers: BTreeMap::new(),
        },
    };
    assert!(codex_user_mcp_config(std::slice::from_ref(&server)).is_err());
    assert!(acp_user_mcp_servers(std::slice::from_ref(&server)).is_err());
}

#[test]
fn codex_builtin_mcp_config_keeps_credentials_out_of_overrides() {
    let server = McpServer::Http {
        name: "computer_use".to_owned(),
        url: "http://127.0.0.1:1234/mcp".to_owned(),
        headers: vec![poracode_supervisor::acp_client::HttpHeader {
            name: "Authorization".to_owned(),
            value: "Bearer fixture-token".to_owned(),
        }],
    };
    let mut files = Vec::new();
    let (servers, env) = codex_builtin_mcp_config(
        std::slice::from_ref(&server),
        Some("/trusted/relay"),
        &mut files,
    )
    .expect("config");
    let (other, _) = codex_builtin_mcp_config(&[server], Some("/trusted/relay"), &mut files)
        .expect("second config");
    assert_ne!(servers, other);
    let servers = servers.expect("servers");
    let (key, entry) = servers
        .as_object()
        .expect("server object")
        .iter()
        .next()
        .expect("server");
    assert!(key.starts_with("mcp_servers.poracode_computer_use_"));
    assert!(env.is_empty());
    assert_eq!(entry["command"], "/trusted/relay");
    assert_eq!(entry["args"][0], "--launch-file");
    let path = Path::new(entry["args"][1].as_str().expect("private file"));
    assert_eq!(path, files[0].path());
    let bytes = URL_SAFE_NO_PAD
        .decode(std::fs::read(path).expect("read"))
        .expect("decode");
    let envelope: Value = serde_json::from_slice(&bytes).expect("envelope");
    assert_eq!(envelope["headers"]["Authorization"], "Bearer fixture-token");
    assert_eq!(envelope["kind"], "httpRelay");
    drop(files);
    assert!(!path.exists());
    assert!(!servers.to_string().contains("fixture-token"));
    assert_eq!(entry["tool_timeout_sec"], 30);
    assert_eq!(entry["startup_timeout_sec"], 30);
    let mut overrides =
        Some(json!({"mcp_servers.other": {"enabled": true}, "model_reasoning_summary": "auto"}));
    apply_codex_mcp(&mut overrides, &Some(servers.clone()));
    assert_eq!(
        overrides.as_ref().expect("overrides")["mcp_servers.other"]["enabled"],
        true
    );
    assert_eq!(overrides.as_ref().expect("overrides")[key], *entry);
}

#[test]
fn builtin_mcp_rejects_invalid_servers() {
    let server = |name: &str| McpServer::Http {
        name: name.to_owned(),
        url: "http://127.0.0.1:1234/mcp".to_owned(),
        headers: Vec::new(),
    };
    assert!(codex_builtin_mcp_config(&[server("computer_use")], None, &mut Vec::new()).is_err());
    assert!(codex_builtin_mcp_config(&[server("other")], None, &mut Vec::new()).is_err());
}

/// The host keeps running a tool after its client gives up, so every launch
/// path waits longer than the longest `wait_for_thread` (1800 s).
#[test]
fn app_controls_calls_outlast_the_longest_bounded_wait() {
    let server = McpServer::Http {
        name: "poracode".to_owned(),
        url: "http://127.0.0.1:1238/mcp".to_owned(),
        headers: vec![HttpHeader {
            name: "Authorization".to_owned(),
            value: "Bearer fixture-token".to_owned(),
        }],
    };
    let servers = std::slice::from_ref(&server);
    let codex = codex_builtin_mcp_config(servers, None, &mut Vec::new())
        .expect("codex")
        .0
        .expect("codex config");
    for entry in codex.as_object().expect("servers").values() {
        assert_eq!(entry["tool_timeout_sec"], 1_860);
        assert!(entry.get("default_tools_approval_mode").is_none());
    }
    let sidecar = sidecar_mcp_servers("claude", &[], servers).expect("sidecar");
    assert_eq!(sidecar[0]["timeoutMs"], 1_860_000);
    let terminal = super::super::user_mcp::UserMcpServer::from_builtin(&server);
    assert_eq!(terminal.timeout_ms, 1_860_000);
}

#[test]
fn builtins_preserve_distinct_servers_and_reject_unsafe_endpoints() {
    let server = |name: &str, url: &str| McpServer::Http {
        name: name.to_owned(),
        url: url.to_owned(),
        headers: vec![HttpHeader {
            name: "Authorization".to_owned(),
            value: format!("Bearer {name}-token"),
        }],
    };
    let servers = [
        server("computer_use", "http://127.0.0.1:1234/mcp"),
        server("browser", "http://127.0.0.1:1235/mcp"),
        server("chrome", "http://127.0.0.1:1236/mcp"),
        server("crossagents", "http://127.0.0.1:1237/mcp"),
        server("poracode", "http://127.0.0.1:1238/mcp"),
    ];
    let (config, env) = codex_builtin_mcp_config(&servers, Some("/trusted/relay"), &mut Vec::new())
        .expect("config");
    let config = config.expect("servers");
    assert_eq!(config.as_object().expect("object").len(), 5);
    assert_eq!(env.len(), 4);
    assert!(!config.to_string().contains("computer_use-token"));
    for name in ["browser", "chrome", "crossagents", "poracode"] {
        let (key, entry) = config
            .as_object()
            .expect("object")
            .iter()
            .find(|(key, _)| key.starts_with(&format!("mcp_servers.poracode_{name}_")))
            .expect("builtin");
        assert!(key.contains(name));
        let var = entry["bearer_token_env_var"].as_str().expect("env var");
        assert_eq!(env.get(var), Some(&format!("{name}-token")));
        assert!(!config.to_string().contains(&format!("{name}-token")));
    }
    let muse = muse_user_mcp_config(&[], &servers)
        .expect("muse")
        .expect("builtins");
    for name in [
        "computer_use",
        "browser",
        "chrome",
        "crossagents",
        "poracode",
    ] {
        assert_eq!(
            muse[name]["headers"]["Authorization"],
            format!("Bearer {name}-token")
        );
    }
    let sidecar = sidecar_mcp_servers("claude", &[], &servers).expect("sidecar");
    let crossagents = sidecar
        .iter()
        .find(|server| server["id"] == "crossagents")
        .expect("crossagents");
    assert_eq!(crossagents["name"], "crossagents");
    assert_eq!(crossagents["timeoutMs"], 600_000);
    let codex = codex_builtin_mcp_config(
        &[server("crossagents", "http://127.0.0.1:1237/mcp")],
        None,
        &mut Vec::new(),
    )
    .expect("codex crossagents")
    .0
    .expect("codex config");
    assert!(
        codex
            .as_object()
            .expect("servers")
            .values()
            .any(|entry| entry["tool_timeout_sec"] == 600
                && entry["default_tools_approval_mode"] == "approve")
    );
    for url in [
        "http://example.com:1235/mcp",
        "http://127.0.0.1:1235/mcp?token=other",
        "http://127.0.0.1:1235/other",
    ] {
        assert!(
            codex_builtin_mcp_config(&[server("browser", url)], None, &mut Vec::new()).is_err()
        );
        assert!(
            codex_builtin_mcp_config(&[server("crossagents", url)], None, &mut Vec::new()).is_err()
        );
        assert!(muse_user_mcp_config(&[], &[server("browser", url)]).is_err());
    }
    assert!(
        codex_builtin_mcp_config(
            &[
                server("browser", "http://127.0.0.1:1235/mcp"),
                server("browser", "http://127.0.0.1:1236/mcp"),
            ],
            None,
            &mut Vec::new()
        )
        .is_err()
    );
    assert!(
        muse_user_mcp_config(
            &[],
            &[
                server("browser", "http://127.0.0.1:1235/mcp"),
                server("browser", "http://127.0.0.1:1236/mcp"),
            ]
        )
        .is_err()
    );
}

#[test]
fn muse_mcp_maps_supported_transports_and_rejects_unenforceable_restrictions() {
    let server = |name: &str, transport| UserMcpServer {
        id: name.to_owned(),
        name: name.to_owned(),
        timeout_ms: 30_000,
        disabled_tools: Vec::new(),
        approval_mode: None,
        transport,
    };
    let stdio = server(
        "local",
        UserMcpTransport::Stdio {
            command: "example".to_owned(),
            args: vec!["arg".to_owned()],
            env: BTreeMap::new(),
            cwd: None,
        },
    );
    let http = server(
        "remote",
        UserMcpTransport::Http {
            url: "https://example.test/mcp".to_owned(),
            headers: BTreeMap::new(),
        },
    );
    let sse = server(
        "sse",
        UserMcpTransport::Sse {
            url: "https://example.test/sse".to_owned(),
            headers: BTreeMap::new(),
        },
    );
    let config = muse_user_mcp_config(&[stdio.clone(), http, sse], &[])
        .expect("MCP config")
        .expect("supported servers");
    assert_eq!(config["local"]["transport"], "stdio");
    assert_eq!(config["local"]["mode"], "optional");
    assert_eq!(config["remote"]["transport"], "streamableHttp");
    assert!(config.get("sse").is_none());
    let builtin = McpServer::Http {
        name: "computer_use".to_owned(),
        url: "http://127.0.0.1:1234/mcp".to_owned(),
        headers: vec![HttpHeader {
            name: "Authorization".to_owned(),
            value: "Bearer test-token".to_owned(),
        }],
    };
    let builtin_config = muse_user_mcp_config(&[], &[builtin])
        .expect("built-in config")
        .expect("built-in server");
    assert_eq!(
        builtin_config["computer_use"]["headers"]["Authorization"],
        "Bearer test-token"
    );
    assert_eq!(
        builtin_config["computer_use"]["transport"],
        "streamableHttp"
    );
    let mut restricted = stdio;
    restricted.disabled_tools.push("write".to_owned());
    assert!(muse_user_mcp_config(&[restricted], &[]).is_err());
}
#[test]
fn codex_slash_commands_match_native_grammar() {
    assert_eq!(codex_slash_command(" /goal "), Some(("view", None)));
    for alias in ["clear", "RESET", "off", "None"] {
        assert_eq!(
            codex_slash_command(&format!("/goal {alias}")),
            Some(("clear", None))
        );
    }
    assert_eq!(codex_slash_command("/goal PAUSE"), Some(("pause", None)));
    assert_eq!(codex_slash_command("/goal resume"), Some(("resume", None)));
    assert_eq!(
        codex_slash_command("/goal finish\nthis"),
        Some(("replace", Some("finish\nthis")))
    );
    assert_eq!(codex_slash_command(" /compact "), Some(("compact", None)));
    assert_eq!(codex_slash_command("/compact text"), None);
    assert_eq!(codex_slash_command("/goals"), None);
}

#[test]
fn codex_goal_controls_use_native_methods() {
    assert_eq!(
        codex_goal_request("remote", "edit", Some("new goal")),
        Ok((
            "thread/goal/set",
            json!({"threadId":"remote", "objective":"new goal", "status":"active"})
        ))
    );
    for (action, status) in [("pause", "paused"), ("resume", "active")] {
        assert_eq!(
            codex_goal_request("remote", action, None),
            Ok((
                "thread/goal/set",
                json!({"threadId":"remote", "status":status})
            ))
        );
    }
    assert_eq!(
        codex_goal_request("remote", "clear", None),
        Ok(("thread/goal/clear", json!({"threadId":"remote"})))
    );
    assert!(codex_goal_request("remote", "edit", None).is_err());
    assert!(codex_goal_request("remote", "unknown", None).is_err());
}
use crate::native_supervisor::execd_client::ExecdClientConfig;
#[cfg(unix)]
use crate::native_supervisor::sidecar_host::SidecarHostConfig;
#[cfg(unix)]
use poracode_supervisor::sidecar::SidecarPolicy;
#[cfg(unix)]
use std::fs;
use tempfile::TempDir;

#[test]
fn codex_plan_updates_one_item_until_turn_settlement() {
    #[derive(Default)]
    struct Sink(Mutex<Vec<Value>>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.0).push(event);
        }
    }
    let sink = Sink::default();
    let mut mapper = CanonicalTurnMapper::new("host");
    for (thread, status) in [
        ("other", "pending"),
        ("provider", "inProgress"),
        ("provider", "completed"),
    ] {
        map_codex_notification(
            &CodexNotification::Other {
                method: "turn/plan/updated".into(),
                params: json!({"threadId":thread,"plan":[{},{"step":"Build","status":status}]}),
            },
            "provider",
            "turn",
            &mut mapper,
            &sink,
        );
    }
    mapper.emit_turn_result(&sink, "turn", "completed");
    let events = lock_unpoisoned(&sink.0);
    assert_eq!(events[0]["itemType"], "plan");
    assert_eq!(
        events[0]["payload"]["steps"],
        json!([{"step":"Build","status":"in_progress"}])
    );
    assert_eq!(events[1]["type"], "item.updated");
    assert_eq!(events[1]["payload"]["steps"][0]["status"], "completed");
    assert_eq!(events[2]["type"], "item.completed");
    assert_eq!(events[0]["itemId"], events[1]["itemId"]);
    assert_eq!(events[0]["itemId"], events[2]["itemId"]);
    assert!(mapper.codex_step_item_id.is_none());
}

#[test]
fn codex_goal_notifications_preserve_identity_and_filter_threads() {
    #[derive(Default)]
    struct Sink(Mutex<Vec<Value>>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.0).push(event);
        }
    }
    let sink = Sink::default();
    let mut mapper = CanonicalTurnMapper::new("host");
    let notify = |mapper: &mut CanonicalTurnMapper, method: &str, params: Value| {
        map_codex_notification(
            &CodexNotification::Other {
                method: method.into(),
                params,
            },
            "provider",
            "",
            mapper,
            &sink,
        );
    };
    notify(
        &mut mapper,
        "thread/goal/updated",
        json!({"threadId":"other","goal":{"status":"active"}}),
    );
    assert!(lock_unpoisoned(&sink.0).is_empty());
    notify(
        &mut mapper,
        "thread/goal/updated",
        json!({"threadId":"provider","goal":{
            "threadId":"provider","objective":" First ","status":"active","createdAt":1,"updatedAt":2
        }}),
    );
    notify(
        &mut mapper,
        "thread/goal/updated",
        json!({"threadId":"provider","goal":{
            "threadId":"provider","objective":"First","status":"blocked","createdAt":1
        }}),
    );
    notify(
        &mut mapper,
        "thread/goal/updated",
        json!({"threadId":"provider","goal":{
            "threadId":"provider","objective":"Second","status":"usageLimited","createdAt":3
        }}),
    );
    notify(
        &mut mapper,
        "thread/goal/cleared",
        json!({"threadId":"provider"}),
    );
    let events = lock_unpoisoned(&sink.0);
    assert_eq!(events.len(), 8);
    assert_eq!(events[0]["type"], "item.started");
    assert_eq!(events[0]["payload"]["action"], "set");
    assert_eq!(events[2]["type"], "item.updated");
    assert_eq!(events[2]["itemId"], events[0]["itemId"]);
    assert_eq!(events[2]["payload"]["status"], "paused");
    assert_ne!(events[4]["itemId"], events[0]["itemId"]);
    assert_eq!(events[4]["payload"]["status"], "budget_limited");
    assert_eq!(events[6]["itemId"], events[4]["itemId"]);
    assert_eq!(events[6]["payload"]["action"], "cleared");
    assert!(mapper.goal_seen);
}

mod acp_agy_rows;
mod acp_background_rows;
mod acp_bypass_launch;
mod acp_config_options;
mod acp_config_sync;
mod acp_dropped_session;
mod acp_empty_reply;
mod acp_errors;
mod acp_files;
mod acp_followed_sessions;
mod acp_meta_tools;
mod acp_parity;
mod acp_permissions;
mod acp_questions;
mod acp_sessions;
mod acp_terminals;
mod acp_tool_calls;
mod acp_turn_hold;
mod antigravity_reports;
mod antigravity_subagents;
mod codex_app_server;
mod commandcode_steps;
mod devin_background;
mod devin_diagnostics;
mod fx_acp;
mod gemini_env;
mod muse_msp;
mod opencode_transcript;
mod pi_session;
mod qwen_task_ends;

#[cfg(unix)]
mod turns;

#[cfg(windows)]
mod wsl_live;

#[cfg(unix)]
struct CollectingSink {
    events: Mutex<Vec<Value>>,
    session_refs: Mutex<Vec<String>>,
    cv: Condvar,
}

#[cfg(unix)]
impl CollectingSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: Mutex::new(Vec::new()),
            session_refs: Mutex::new(Vec::new()),
            cv: Condvar::new(),
        })
    }

    fn wait_until<F>(&self, timeout: Duration, mut pred: F) -> bool
    where
        F: FnMut(&[Value]) -> bool,
    {
        let deadline = Instant::now() + timeout;
        let mut guard = lock_unpoisoned(&self.events);
        while !pred(&guard) {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            let (next, _) = self
                .cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard = next;
        }
        true
    }

    fn snapshot(&self) -> Vec<Value> {
        lock_unpoisoned(&self.events).clone()
    }
}

#[cfg(unix)]
impl ProviderEventSink for CollectingSink {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.events).push(event);
        self.cv.notify_all();
    }

    fn on_session_ref(&self, session_id: &str) {
        lock_unpoisoned(&self.session_refs).push(session_id.to_owned());
    }
}

#[cfg(unix)]
fn write_exec_script(dir: &TempDir, name: &str, body: &str) -> String {
    let path = dir.path().join(name);
    crate::test_script::write_executable(&path, body);
    path.to_string_lossy().into_owned()
}

#[cfg(unix)]
fn make_executor(dir: &TempDir, sidecar_cfg: SidecarHostConfig, spike: bool) -> ProviderExecutor {
    let execd = Arc::new(
        ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
            .expect("direct execd"),
    );
    let sidecar = Arc::new(SidecarManager::new(sidecar_cfg));
    let dispatcher = Arc::new(
        ProviderRuntimeDispatcher::from_manifests(default_class1_acp_manifests())
            .expect("valid default manifests")
            .with_claude_rust_spike(spike),
    );
    ProviderExecutor::new(execd, sidecar, dispatcher)
}

#[cfg(unix)]
#[test]
fn provider_exit_can_release_last_handle_on_its_worker() {
    struct ExitSink {
        owner: Mutex<mpsc::Receiver<Arc<dyn ProviderSessionHandle>>>,
        done: mpsc::Sender<()>,
    }
    impl ProviderEventSink for ExitSink {
        fn on_runtime_event(&self, _: Value) {}
        fn on_exit(&self, _: Option<i32>, _: Option<&str>) {
            let handle = lock_unpoisoned(&self.owner)
                .recv_timeout(Duration::from_secs(5))
                .expect("handle");
            drop(handle);
            self.done.send(()).expect("exit completed");
        }
    }
    let dir = TempDir::new().expect("tempdir");
    let script = write_exec_script(&dir, "exit.sh", "#!/bin/sh\nread -r line\nexit 1\n");
    let executor = make_executor(&dir, SidecarHostConfig::new(), true);
    let (owner_tx, owner) = mpsc::channel();
    let (done, done_rx) = mpsc::channel();
    let config = ProviderSessionConfig::new(
        "claude",
        "exit-worker",
        dir.path().to_string_lossy().as_ref(),
    )
    .with_command_override(script)
    .with_args_override(Vec::new());
    let session = executor
        .open_session(
            config,
            Arc::new(ExitSink {
                owner: Mutex::new(owner),
                done,
            }),
        )
        .expect("session");
    session.send_prompt("turn", "fixture").expect("enqueue");
    assert!(owner_tx.send(session).is_ok());
    done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("worker released its last handle");
}

#[cfg(unix)]
#[test]
fn claude_mcp_updates_precede_prompts_and_rejection_stops_the_session() {
    let dir = TempDir::new().expect("temporary directory");
    let trace = dir.path().join("trace");
    let script = write_exec_script(
        &dir,
        "fake-claude.sh",
        r#"#!/bin/sh
set -eu
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$PORACODE_FIXTURE_TRACE"
  case "$line" in
    *'"subtype":"mcp_set_servers"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
      if [ -z "$id" ]; then exit 1; fi
      case "$line" in
        *'"rejected"'*)
          printf '{"type":"control_response","response":{"subtype":"error","request_id":"%s","error":"private-fixture-error"}}\n' "$id"
          ;;
        *)
          printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":{"added":[],"removed":[],"errors":{}}}}\n' "$id"
          ;;
      esac
      ;;
    *'"type":"user"'*)
      printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"result":"ok"}'
      ;;
  esac
done
"#,
    );
    let server = |name: &str, port: u16| UserMcpServer {
        id: name.to_owned(),
        name: name.to_owned(),
        timeout_ms: 1000,
        disabled_tools: Vec::new(),
        approval_mode: None,
        transport: UserMcpTransport::Http {
            url: format!("http://127.0.0.1:{port}/mcp"),
            headers: BTreeMap::new(),
        },
    };
    let initial = vec![server("docs", 1234)];
    let mut config = ProviderSessionConfig::new(
        "claude",
        "claude-mcp-fixture",
        dir.path().to_string_lossy().as_ref(),
    )
    .with_command_override(script)
    .with_args_override(Vec::new());
    config.env.insert(
        "PORACODE_FIXTURE_TRACE".to_owned(),
        trace.to_string_lossy().into_owned(),
    );
    config.user_mcp_servers = initial.clone();
    let executor = make_executor(&dir, SidecarHostConfig::new(), true);
    let sink = CollectingSink::new();
    let session = executor
        .open_session(config, sink.clone())
        .expect("open fixture session");
    for (index, servers) in [
        initial.clone(),
        initial.clone(),
        vec![server("docs", 1235)],
        vec![],
    ]
    .iter()
    .enumerate()
    {
        session
            .start_mcp_turn("turn", "fixture prompt", &json!({}), servers, &[], None)
            .expect("enqueue turn");
        assert!(sink.wait_until(Duration::from_secs(5), |events| {
            events
                .iter()
                .filter(|event| event["type"] == "turn.completed")
                .count()
                > index
        }));
    }
    session
        .start_mcp_turn(
            "rejected-turn",
            "must not be sent",
            &json!({}),
            &[server("rejected", 1236)],
            &[],
            None,
        )
        .expect("enqueue rejected turn");
    assert!(sink.wait_until(Duration::from_secs(5), |events| {
        events.iter().any(|event| event["type"] == "session.exited")
            && events.iter().any(|event| {
                event["type"] == "turn.completed"
                    && event["turnId"] == "rejected-turn"
                    && event["state"] == "failed"
            })
    }));
    session.close().expect("close session");
    assert!(
        session
            .start_mcp_turn(
                "after-close",
                "must not be sent",
                &json!({}),
                &initial,
                &[],
                None
            )
            .is_err()
    );
    let trace = fs::read_to_string(trace).expect("read fixture trace");
    let frames: Vec<Value> = trace
        .lines()
        .map(|line| serde_json::from_str(line).expect("frame"))
        .collect();
    assert_eq!(frames.len(), 8);
    assert_eq!(
        frames[0]["request"]["servers"]["docs"]["url"],
        "http://127.0.0.1:1234/mcp"
    );
    assert_eq!(frames[1]["type"], "user");
    assert_eq!(frames[2]["type"], "user");
    assert_eq!(frames[3]["request"]["subtype"], "mcp_set_servers");
    assert_eq!(
        frames[3]["request"]["servers"]["docs"]["url"],
        "http://127.0.0.1:1235/mcp"
    );
    assert_eq!(frames[4]["type"], "user");
    assert_eq!(frames[5]["request"]["servers"], json!({}));
    assert_eq!(frames[6]["type"], "user");
    assert_eq!(frames[7]["request"]["subtype"], "mcp_set_servers");
    assert!(frames[7]["request"]["servers"].get("rejected").is_some());
    assert!(!trace.contains("must not be sent"));
    assert!(
        sink.snapshot()
            .iter()
            .all(|event| !event.to_string().contains("private-fixture-error"))
    );
}

#[test]
fn kimi_acp_launch_passes_selected_model_before_subcommand() {
    use super::{ProviderSessionConfig, acp_manifest_args, default_class1_acp_manifests};
    let manifests = default_class1_acp_manifests();
    let kimi = manifests.iter().find(|m| m.id == "kimi").expect("kimi");
    let config = ProviderSessionConfig::new("kimi", "thread", ".")
        .with_model("kimi-code/kimi-for-coding")
        .with_reasoning_effort("low");
    assert_eq!(
        acp_manifest_args(kimi, &config),
        ["-m", "kimi-code/kimi-for-coding", "acp"]
    );
    let overridden = config.with_args_override(vec!["custom".to_owned()]);
    assert_eq!(acp_manifest_args(kimi, &overridden), ["custom"]);
    let default = ProviderSessionConfig::new("kimi", "thread", ".");
    assert_eq!(acp_manifest_args(kimi, &default), ["acp"]);
    let qwen = manifests.iter().find(|m| m.id == "qwen").expect("qwen");
    assert_eq!(
        acp_manifest_args(qwen, &default.with_model("other")),
        ["--acp"]
    );
}

#[test]
fn default_class1_acp_manifests_contains_all_10_providers() {
    let manifests = default_class1_acp_manifests();
    assert_eq!(manifests.len(), 10);
    let ids: Vec<String> = manifests.iter().map(|m| m.id.clone()).collect();
    assert_eq!(
        ids,
        [
            "qwen",
            "qoder",
            "factory",
            "fx",
            "copilot",
            "deepseek",
            "commandcode",
            "gemini",
            "kimi",
            "acp-generic",
        ]
    );
    let dispatcher =
        ProviderRuntimeDispatcher::from_manifests(manifests).expect("dispatcher builds");
    for id in &ids {
        let plan = dispatcher.resolve(id).expect("resolve provider");
        assert_eq!(plan.lane, RuntimeLane::Acp);
    }
}

fn pipe_env_value(provider: &str, extra_env: BTreeMap<String, String>, key: &str) -> String {
    let dir = TempDir::new().expect("tempdir");
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(dir.path())).expect("direct execd");
    let config = ProviderSessionConfig::new(provider, "chat", dir.path().to_string_lossy());
    #[cfg(windows)]
    let (command, args) = (
        "cmd.exe",
        vec!["/d".into(), "/c".into(), "echo".into(), format!("%{key}%")],
    );
    #[cfg(unix)]
    let (command, args) = ("/usr/bin/printenv", vec![key.to_owned()]);
    let pipe = spawn_pipe_for_config(&execd, provider, command, args, &config, extra_env)
        .expect("open pipe");
    let mut output = String::new();
    pipe.reader().read_to_string(&mut output).expect("read env");
    output.trim().to_owned()
}

#[test]
fn structured_agents_disable_background_updates() {
    assert_eq!(
        pipe_env_value(
            "antigravity",
            BTreeMap::new(),
            "AGY_CLI_DISABLE_AUTO_UPDATE"
        ),
        "true"
    );
    assert_eq!(
        pipe_env_value(
            "commandcode:work",
            BTreeMap::new(),
            "COMMANDCODE_SKIP_UPDATES"
        ),
        "1"
    );
}

#[cfg(unix)]
#[test]
fn execd_pipe_io_reads_writes_and_reaches_eof() {
    let dir = TempDir::new().expect("tempdir");
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(dir.path())).expect("direct execd");
    let mut params = ExecdStartParams::new(
        "test:pipe",
        "/bin/sh",
        dir.path().to_string_lossy().as_ref(),
    );
    params.args = vec!["-c".to_owned(), "cat".to_owned()];

    let pipe = ExecdPipeIo::open(&execd, params).expect("open pipe");
    let (mut reader, mut writer) = pipe.split();
    reader.deadline = Some(Instant::now() + Duration::from_millis(50));
    assert_eq!(
        reader.read(&mut [0]).expect_err("deadline").kind(),
        io::ErrorKind::TimedOut
    );
    reader.deadline = None;
    writer.write_all(b"ping\n").expect("write");
    writer.flush().expect("flush");

    let mut buf_reader = BufReader::new(&mut reader);
    let mut line = String::new();
    buf_reader.read_line(&mut line).expect("read line");
    assert_eq!(line, "ping\n");

    assert!(writer.close().expect("close"));
    let mut rest = String::new();
    buf_reader.read_to_string(&mut rest).expect("read eof");
    assert!(writer.is_eof());
}

#[cfg(unix)]
#[test]
fn execd_pipe_io_wakes_blocked_reader_on_close_and_tracks_acked_bytes() {
    let dir = TempDir::new().expect("tempdir");
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(dir.path())).expect("direct execd");
    let mut params = ExecdStartParams::new(
        "test:pipe-close-wake",
        "/bin/sh",
        dir.path().to_string_lossy().as_ref(),
    );
    // Emit >64 KiB of stdout so batch ack accounting advances, then stay open until close().
    params.args = vec![
        "-c".to_owned(),
        "head -c 81920 /dev/zero | tr '\\0' 'x'; sleep 30".to_owned(),
    ];

    let pipe = ExecdPipeIo::open(&execd, params).expect("open pipe");
    let (mut reader, writer) = pipe.split();

    let mut total = 0usize;
    let mut chunk = [0u8; 8192];
    while total < 81_920 {
        let n = reader.read(&mut chunk).expect("read chunk");
        assert!(n > 0, "unexpected early eof at {total} bytes");
        total += n;
    }
    {
        let guard = lock_unpoisoned(&writer.core.state);
        assert!(
            guard.acked_bytes >= PIPE_ACK_BATCH_BYTES,
            "expected acked_bytes >= {}, got {}",
            PIPE_ACK_BATCH_BYTES,
            guard.acked_bytes
        );
    }

    let reader_thread = thread::spawn(move || {
        let mut buf = [0u8; 64];
        reader.read(&mut buf)
    });
    thread::sleep(Duration::from_millis(50));
    assert!(writer.close().expect("close"));
    let eof_read = reader_thread
        .join()
        .expect("reader thread join")
        .expect("reader eof");
    assert_eq!(eof_read, 0);
    assert!(writer.is_eof());
}

#[cfg(unix)]
#[test]
fn idle_json_pipe_acknowledges_partial_frames_and_releases_capacity() {
    let dir = TempDir::new().expect("tempdir");
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(dir.path())).expect("direct execd");
    let mut params = ExecdStartParams::new(
        "test:idle-json",
        "/bin/sh",
        dir.path().to_string_lossy().as_ref(),
    );
    params.args = vec![
        "-c".into(),
        "read start; head -c 5000000 /dev/zero | tr '\\0' x; read finish; printf '\\n'".into(),
    ];
    let (mut reader, mut writer) = ExecdPipeIo::open(&execd, params)
        .expect("open pipe")
        .split();
    let (tx, _rx) = mpsc::channel();
    let _pending = install_pipe_wake(&writer.core, tx);
    writer.write_all(b"start\n").expect("start output");
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut state = lock_unpoisoned(&writer.core.state);
    while state.buf.len() < 5_000_000 {
        let remaining = deadline.saturating_duration_since(Instant::now());
        assert!(!remaining.is_zero(), "partial frame stalled");
        state = writer
            .core
            .data_cv
            .wait_timeout(state, remaining)
            .expect("wait")
            .0;
    }
    assert!(state.acked_bytes >= 4 * 1024 * 1024);
    assert_eq!(state.newlines, 0);
    drop(state);
    writer.write_all(b"finish\n").expect("finish frame");
    let mut bytes = vec![0; 5_000_001];
    reader.read_exact(&mut bytes).expect("read frame");
    assert_eq!(bytes.last(), Some(&b'\n'));
    assert!(lock_unpoisoned(&writer.core.state).buf.capacity() <= 1024 * 1024);
    let _ = writer.close();
}

#[cfg(unix)]
#[test]
fn acp_prompt_failure_preserves_exit_reason() {
    struct ExitReasonSink(mpsc::Sender<Option<String>>);
    impl ProviderEventSink for ExitReasonSink {
        fn on_runtime_event(&self, _: Value) {}
        fn on_exit(&self, _: Option<i32>, reason: Option<&str>) {
            let _ = self.0.send(reason.map(str::to_owned));
        }
    }

    let dir = TempDir::new().expect("tempdir");
    let script = write_exec_script(
        &dir,
        "failed-acp.sh",
        r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}' ;;
    *'"method":"session/new"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"acp-sess-1"}}' ;;
    *'"method":"session/prompt"'*) exit 1 ;;
  esac
done
"#,
    );
    let executor = make_executor(&dir, SidecarHostConfig::new(), false);
    let (tx, rx) = mpsc::channel();
    let config =
        ProviderSessionConfig::new("qwen", "failed-acp", dir.path().to_string_lossy().as_ref())
            .with_command_override(&script)
            .with_args_override(Vec::new());
    let session = executor
        .open_session(config, Arc::new(ExitReasonSink(tx)))
        .expect("open");
    session.send_prompt("turn-1", "hello").expect("enqueue");
    let reason = rx.recv_timeout(Duration::from_secs(5)).expect("exit");
    assert!(reason.is_some_and(|message| !message.is_empty()));
}

#[cfg(unix)]
#[test]
fn acp_lane_streams_canonical_events_and_resolves_permission_request() {
    let dir = TempDir::new().expect("tempdir");
    let script = write_exec_script(
        &dir,
        "fake-acp.sh",
        r#"#!/bin/sh
set -eu
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}'
      ;;
    *'"method":"session/new"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"acp-sess-1"}}'
      ;;
    *'"method":"session/prompt"'*)
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-sess-1","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"thinking..."}}}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-sess-1","update":{"sessionUpdate":"tool_call","toolCallId":"tc-1","title":"Run ls","kind":"execute","status":"in_progress","rawInput":{"command":"ls"}}}}'
      printf '%s\n' '{"jsonrpc":"2.0","id":99,"method":"session/request_permission","params":{"sessionId":"acp-sess-1","toolCall":{"toolCallId":"tc-1","title":"Run ls","kind":"execute","rawInput":{"command":"ls"}},"options":[{"optionId":"allow-once","name":"Allow"}]}}'
      IFS= read -r perm_reply
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-sess-1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-1","status":"completed"}}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"acp-sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"done"}}}}'
      printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
      ;;
  esac
done
"#,
    );

    let executor = make_executor(&dir, SidecarHostConfig::new(), false);
    let sink = CollectingSink::new();
    let cfg = ProviderSessionConfig::new(
        "qwen",
        "thread-acp-1",
        dir.path().to_string_lossy().as_ref(),
    )
    .with_command_override(&script)
    .with_args_override(Vec::new());

    let session = executor
        .open_session(cfg, sink.clone())
        .expect("open_session");
    session
        .send_prompt("turn-1", "list files")
        .expect("send_prompt");

    assert!(sink.wait_until(Duration::from_secs(3), |evs| {
        evs.iter().any(|e| e["type"] == "request.opened")
    }));
    let req_id = sink
        .snapshot()
        .into_iter()
        .find(|e| e["type"] == "request.opened")
        .and_then(|e| e["requestId"].as_str().map(str::to_owned))
        .expect("requestId");

    session
        .respond_server_request(&req_id, json!({ "optionId": "allow-once" }))
        .expect("respond_server_request");

    assert!(sink.wait_until(Duration::from_secs(3), |evs| {
        evs.iter().any(|e| e["type"] == "turn.completed")
    }));

    let events = sink.snapshot();
    assert!(events.iter().any(|e| e["type"] == "session.started"));
    assert!(events.iter().any(|e| e["type"] == "turn.started"));
    assert!(events.iter().any(|e| {
        e["type"] == "content.delta"
            && e["stream"] == "reasoning_text"
            && e["delta"] == "thinking..."
    }));
    assert!(events.iter().any(|e| {
        e["type"] == "content.delta" && e["stream"] == "assistant_text" && e["delta"] == "done"
    }));
    assert!(events.iter().any(|e| {
        e["type"] == "request.resolved" && e["requestId"] == req_id && e["outcome"] == "accepted"
    }));
    assert!(
        events
            .iter()
            .any(|e| { e["type"] == "turn.completed" && e["state"] == "completed" })
    );

    session.close().expect("close");
    executor.clean_shutdown();
}

#[cfg(unix)]
#[test]
fn codex_lane_and_claude_spike_run_one_shot_work() {
    let dir = TempDir::new().expect("tempdir");
    let codex_script = write_exec_script(
        &dir,
        "fake-codex.sh",
        r#"#!/bin/sh
set -eu
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"userAgent":"codex-test","codexHome":"/tmp","platformFamily":"unix","platformOs":"macos"}}'
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"codex-th-1"}}}'
      ;;
    *'"method":"turn/interrupt"'*)
      case "$line" in
        *'"turnId":"stale"'*)
          printf '%s\n' '{"jsonrpc":"2.0","id":"poracode-interrupt-stale","error":{"code":-32602,"message":"expected active turn id live but found stale"}}'
          ;;
        *'"turnId":"live"'*)
          printf '%s\n' '{"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"codex-th-1","turn":{"id":"live","status":"interrupted"}}}'
          printf '%s\n' '{"jsonrpc":"2.0","id":"poracode-interrupt-retry-live","result":{}}'
          ;;
        *) exit 1 ;;
      esac
      ;;
    *'"method":"turn/start"'*)
      case "$line" in
        *'"id":4,'*)
          printf '%s\n' '{"jsonrpc":"2.0","id":4,"result":{"turn":{"id":"stale","status":"inProgress"}}}'
          printf '%s\n' '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"codex-th-1","turnId":"stale","itemId":"msg-2","delta":"interrupt me"}}'
          continue
          ;;
      esac
      case "$line" in *'"model":"gpt-5.6-terra"'*) ;; *) exit 1 ;; esac
      case "$line" in *'"effort":"low"'*) ;; *) exit 1 ;; esac
      printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"turn":{"id":"codex-turn-1","status":"inProgress"}}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"turn/started","params":{"threadId":"codex-th-1","turn":{"id":"codex-turn-1","status":"inProgress"}}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"codex-th-1","turnId":"codex-turn-1","itemId":"msg-1","delta":"codex ok"}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"codex-th-1","turn":{"id":"codex-turn-1","status":"completed"}}}'
      ;;
  esac
done
"#,
    );

    let executor = make_executor(&dir, SidecarHostConfig::new(), true);
    let sink = CollectingSink::new();
    let cfg = ProviderSessionConfig::new(
        "codex",
        "thread-codex-1",
        dir.path().to_string_lossy().as_ref(),
    )
    .with_model("initial-model")
    .with_reasoning_effort("high")
    .with_command_override(&codex_script)
    .with_args_override(Vec::new());
    let session = executor
        .open_session(cfg, sink.clone())
        .expect("open codex");
    session
        .start_turn(
            "t1",
            "hi",
            Some(&json!({"model":"gpt-5.6-terra","effort":"low"})),
        )
        .expect("prompt codex");
    assert!(sink.wait_until(Duration::from_secs(3), |evs| {
        evs.iter().any(|e| e["type"] == "turn.completed")
    }));
    assert!(
        sink.snapshot()
            .iter()
            .any(|e| { e["type"] == "content.delta" && e["delta"] == "codex ok" })
    );
    session
        .start_turn("t2", "cancel", None)
        .expect("start second turn");
    assert!(sink.wait_until(Duration::from_secs(5), |events| {
        events
            .iter()
            .any(|e| e["type"] == "content.delta" && e["delta"] == "interrupt me")
    }));
    session.interrupt(Some("t2")).expect("interrupt");
    assert!(sink.wait_until(Duration::from_secs(5), |events| {
        events
            .iter()
            .any(|e| e["type"] == "turn.completed" && e["state"] == "interrupted")
    }));
    session.close().expect("close codex");
    executor.clean_shutdown();
}

/// A sidecar session against a Node script that answers hello and
/// `start_session`, then handles each later frame with `on_frame`.
fn scripted_sidecar_session(
    dir: &TempDir,
    provider_id: &str,
    on_frame: &str,
    sink: Arc<dyn ProviderEventSink>,
) -> (Arc<SidecarManager>, Arc<dyn ProviderSessionHandle>) {
    let script = dir.path().join("fake-sidecar.cjs");
    std::fs::write(
        &script,
        format!(
            r#"const send = (event) => process.stdout.write(JSON.stringify(event) + "\n");
let started;
require("node:readline").createInterface({{ input: process.stdin }}).on("line", (line) => {{
  const frame = JSON.parse(line);
  if (frame.type === "hello") return send({{ type: "hello", protocolVersion: 6, sidecarVersion: "test" }});
  if (frame.type === "start_session") {{
    started = frame;
    return send({{ type: "session_started", sessionId: frame.sessionId }});
  }}
  if (frame.type === "shutdown") process.exit(0);
  {on_frame}
}});"#
        ),
    )
    .expect("write fake sidecar");
    let manager = Arc::new(SidecarManager::new(
        crate::native_supervisor::sidecar_host::SidecarHostConfig::new()
            .with_script_path(&script)
            .with_node_executable("node"),
    ));
    let config = ProviderSessionConfig::new(
        provider_id,
        "thread-1",
        dir.path().to_string_lossy().as_ref(),
    );
    let session = open_sidecar_session(&manager, &config, sink).expect("open sidecar session");
    (manager, session)
}

struct IgnoreEvents;

impl ProviderEventSink for IgnoreEvents {
    fn on_runtime_event(&self, _: Value) {}
}

#[test]
fn sidecar_sessions_run_provider_session_actions() {
    let dir = TempDir::new().expect("tempdir");
    let (manager, session) = scripted_sidecar_session(
        &dir,
        "claude",
        r#"if (frame.type !== "invoke_session_action") return;
  const ok = frame.payload.taskId === "live";
  send({ type: "rpc_result", rpcId: frame.rpcId, ok,
    ...(ok ? { result: { action: frame.actionId } } : { error: "task is gone" }) });"#,
        Arc::new(IgnoreEvents),
    );
    assert_eq!(
        session.invoke_session_action("background-task.stop.v1", &json!({"taskId":"live"})),
        Ok(json!({"action":"background-task.stop.v1"}))
    );
    assert_eq!(
        session.invoke_session_action("background-task.stop.v1", &json!({"taskId":"old"})),
        Err("task is gone".to_owned())
    );
    session.close().expect("close");
    manager.clean_shutdown();
}

#[test]
fn a_stopped_sidecar_session_is_force_completed_before_it_ends() {
    let dir = TempDir::new().expect("tempdir");
    let trace = dir.path().join("frames");
    let (manager, session) = scripted_sidecar_session(
        &dir,
        "claude",
        &format!(
            r#"require("node:fs").appendFileSync({trace}, frame.type + " " + frame.actionId + "\n");
  if (frame.type !== "invoke_session_action") return;
  send({{ type: "rpc_result", rpcId: frame.rpcId, ok: true,
    result: {{ warning: "may still be running" }} }});"#,
            trace = json!(trace.to_string_lossy()),
        ),
        Arc::new(IgnoreEvents),
    );
    let (warned, warning) = mpsc::channel();
    session
        .close_stopped(Box::new(move |message| {
            let _ = warned.send(message);
        }))
        .expect("close");
    assert_eq!(
        warning.recv_timeout(Duration::from_secs(10)),
        Ok("may still be running".to_owned())
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    let expected = "invoke_session_action host.force-stop\nend_session undefined\n";
    while std::fs::read_to_string(&trace).unwrap_or_default() != expected {
        assert!(Instant::now() < deadline, "the session was not ended");
        std::thread::sleep(Duration::from_millis(20));
    }
    session.close().expect("closing again does nothing");
    manager.clean_shutdown();
}

#[test]
fn sidecar_sessions_report_their_slash_commands() {
    struct Sink(Mutex<Vec<Value>>, mpsc::Sender<()>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, _: Value) {}
        fn on_slash_commands(&self, commands: Value) {
            lock_unpoisoned(&self.0).push(commands);
            let _ = self.1.send(());
        }
    }
    let dir = TempDir::new().expect("tempdir");
    let (seen_tx, seen_rx) = mpsc::channel();
    let sink = Arc::new(Sink(Mutex::default(), seen_tx));
    let (manager, session) = scripted_sidecar_session(
        &dir,
        "claude",
        r#"if (frame.type !== "send_prompt") return;
  send({ type: "session_status", sessionId: frame.sessionId, status: "working",
    slashCommands: [{ id: "ship", label: "ship" }] });"#,
        Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
    );
    session.send_prompt("turn", "go").expect("send prompt");
    seen_rx
        .recv_timeout(Duration::from_secs(10))
        .expect("slash commands");
    assert_eq!(
        *lock_unpoisoned(&sink.0),
        [json!([{"id":"ship","label":"ship"}])]
    );
    session.close().expect("close");
    manager.clean_shutdown();
}

#[test]
fn sidecar_start_turn_and_segmented_turn_forward_turn_settings() {
    struct DoneSink(mpsc::Sender<String>);
    impl ProviderEventSink for DoneSink {
        fn on_runtime_event(&self, _: Value) {}
        fn on_turn_completed(&self, turn_id: &str, _: Option<&str>) {
            let _ = self.0.send(turn_id.to_owned());
        }
    }

    let dir = TempDir::new().expect("tempdir");
    let trace = dir.path().join("prompts.jsonl");
    let (done_tx, done_rx) = mpsc::channel();
    let (manager, session) = scripted_sidecar_session(
        &dir,
        "claude",
        &format!(
            r#"if (frame.type !== "send_prompt") return;
  require("node:fs").appendFileSync({trace}, JSON.stringify(frame) + "\n");
  send({{ type: "turn_completed", sessionId: frame.sessionId, turnId: frame.turnId, stopReason: "end_turn" }});"#,
            trace = json!(trace.to_string_lossy()),
        ),
        Arc::new(DoneSink(done_tx.clone())),
    );
    session
        .start_turn(
            "t-low",
            "quick check",
            Some(&json!({
                "model": "deepseek-v4p1-flash-1214[1m]",
                "effort": "low",
                "approvalPolicy": "default",
                "mode": "plan",
                "fast": false,
                "env": { "SECRET": "private" }
            })),
        )
        .expect("start_turn low");
    assert_eq!(
        done_rx.recv_timeout(Duration::from_secs(10)),
        Ok("t-low".to_owned())
    );
    session
        .start_turn(
            "t-max",
            "deep check",
            Some(&json!({
                "model": "deepseek-v4p1-flash-1214[1m]",
                "effort": "max",
                "approvalPolicy": "bypassPermissions",
                "fast": true
            })),
        )
        .expect("start_turn max");
    assert_eq!(
        done_rx.recv_timeout(Duration::from_secs(10)),
        Ok("t-max".to_owned())
    );
    let segments = json!([{"kind": "attachment", "path": "/tmp/a.png"}]);
    session
        .start_segmented_turn(
            "t-seg",
            "with attachment",
            Some(&json!({
                "model": "deepseek-v4p1-flash-1214[1m]",
                "effort": "low",
                "mode": "plan"
            })),
            Some(&segments),
        )
        .expect("start_segmented_turn");
    assert_eq!(
        done_rx.recv_timeout(Duration::from_secs(10)),
        Ok("t-seg".to_owned())
    );

    let frames: Vec<Value> = std::fs::read_to_string(&trace)
        .expect("read trace")
        .lines()
        .map(|line| serde_json::from_str(line).expect("json frame"))
        .collect();
    assert_eq!(frames.len(), 3);

    assert_eq!(
        frames[0]["config"],
        json!({
            "model": "deepseek-v4p1-flash-1214[1m]",
            "effort": "low",
            "approvalPolicy": "default",
            "mode": "plan",
            "fast": false
        })
    );
    assert_eq!(
        frames[1]["config"],
        json!({
            "model": "deepseek-v4p1-flash-1214[1m]",
            "effort": "max",
            "approvalPolicy": "bypassPermissions",
            "fast": true
        })
    );
    assert_eq!(
        frames[2]["config"],
        json!({
            "model": "deepseek-v4p1-flash-1214[1m]",
            "effort": "low",
            "mode": "plan"
        })
    );
    assert_eq!(frames[2]["segments"], segments);

    // Local Claude profiles pin model/contextSize and drop effort/fast, while still forwarding permissions.
    let mut local_cfg = ProviderSessionConfig::new(
        "claude",
        "thread-local",
        dir.path().to_string_lossy().as_ref(),
    );
    local_cfg.model = Some("local-alias".to_owned());
    local_cfg.extra = json!({
        "localClaude": true,
        "config": { "model": "local-alias", "contextSize": "128k" }
    });
    let local_session = open_sidecar_session(&manager, &local_cfg, Arc::new(DoneSink(done_tx)))
        .expect("open local");
    local_session
        .start_turn(
            "t-local",
            "local check",
            Some(&json!({
                "model": "other",
                "effort": "max",
                "fast": true,
                "mode": "plan",
                "approvalPolicy": "default"
            })),
        )
        .expect("start_turn local");
    assert_eq!(
        done_rx.recv_timeout(Duration::from_secs(10)),
        Ok("t-local".to_owned())
    );

    let all_frames: Vec<Value> = std::fs::read_to_string(&trace)
        .expect("read trace")
        .lines()
        .map(|line| serde_json::from_str(line).expect("json frame"))
        .collect();
    assert_eq!(all_frames.len(), 4);
    assert_eq!(
        all_frames[3]["config"],
        json!({
            "model": "local-alias",
            "contextSize": "128k",
            "mode": "plan",
            "approvalPolicy": "default"
        })
    );

    local_session.close().expect("close local");
    session.close().expect("close");
    manager.clean_shutdown();
}

#[test]
fn a_borrowed_sdk_runtime_starts_under_the_sidecars_provider_id() {
    #[derive(Default)]
    struct Sink(Mutex<Vec<Value>>, Condvar);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.0).push(event);
            self.1.notify_all();
        }
    }
    let dir = TempDir::new().expect("tempdir");
    let sink = Arc::new(Sink::default());
    let (manager, session) = scripted_sidecar_session(
        &dir,
        "grok",
        r#"if (frame.type !== "send_prompt") return;
  send({ type: "runtime_event", sessionId: frame.sessionId,
    event: { type: "content.delta", itemId: "a", stream: "assistant_text", delta: started.providerId } });"#,
        Arc::clone(&sink) as Arc<dyn ProviderEventSink>,
    );
    assert_eq!(session.provider_id(), "grok");
    session.send_prompt("turn", "go").expect("send prompt");
    let (events, _) = sink
        .1
        .wait_timeout_while(
            lock_unpoisoned(&sink.0),
            Duration::from_secs(10),
            |events| !events.iter().any(|event| event["type"] == "content.delta"),
        )
        .expect("events");
    let delta = events
        .iter()
        .find(|event| event["type"] == "content.delta")
        .expect("delta");
    assert_eq!(delta["delta"], "cursor");
    drop(events);
    session.close().expect("close");
    manager.clean_shutdown();
}

#[cfg(unix)]
#[test]
fn node_sidecar_lane_bridges_sidecar_events() {
    let dir = TempDir::new().expect("tempdir");
    let sidecar_script = write_exec_script(
        &dir,
        "fake-sidecar.sh",
        r#"#!/bin/sh
set -eu
while IFS= read -r line; do
  case "$line" in
    *'"type":"hello"'*)
      printf '%s\n' '{"type":"hello","protocolVersion":6,"sidecarVersion":"test"}'
      ;;
    *'"type":"start_session"'*)
      sid=$(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p')
      printf '{"type":"session_started","sessionId":"%s"}\n' "$sid"
      ;;
    *'"type":"send_prompt"'*)
      sid=$(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p')
      tid=$(printf '%s' "$line" | sed -n 's/.*"turnId":"\([^"]*\)".*/\1/p')
      case "$line" in
        *'"mcpServers":[]'*) ;;
        *) exit 1 ;;
      esac
      case "$line" in
        *'"segments":[{"kind":"attachment"'*) ;;
        *) exit 1 ;;
      esac
      printf '{"type":"runtime_event","sessionId":"%s","event":{"type":"content.delta","itemId":"a","stream":"assistant_text","delta":"sidecar ok"}}\n' "$sid"
      printf '{"type":"turn_completed","sessionId":"%s","turnId":"%s","stopReason":"end_turn"}\n' "$sid" "$tid"
      ;;
    *'"type":"shutdown"'*)
      exit 0
      ;;
  esac
done
"#,
    );

    let sidecar_cfg = SidecarHostConfig::new()
        .with_script_path(&sidecar_script)
        .with_node_executable("/bin/sh")
        .with_policy(SidecarPolicy::new(100, 4));
    let executor = make_executor(&dir, sidecar_cfg, false);
    let sink = CollectingSink::new();
    let cfg = ProviderSessionConfig::new(
        "cursor",
        "thread-cursor-1",
        dir.path().to_string_lossy().as_ref(),
    );
    let session = executor
        .open_session(cfg, sink.clone())
        .expect("open cursor");
    assert_eq!(session.lane(), RuntimeLane::NodeSidecar);
    session
        .start_mcp_turn(
            "turn-c1",
            "hello",
            &json!({}),
            &[],
            &[],
            Some(&json!([{"kind":"attachment", "path":"/tmp/shot.png"}])),
        )
        .expect("send_prompt");
    assert!(sink.wait_until(Duration::from_secs(3), |evs| {
        evs.iter().any(|e| e["type"] == "turn.completed")
    }));
    assert!(
        sink.snapshot()
            .iter()
            .any(|e| { e["type"] == "content.delta" && e["delta"] == "sidecar ok" })
    );
    session.close().expect("close");
    executor.clean_shutdown();
}

#[test]
fn sidecar_completion_releases_mapper_before_draining_followups() {
    struct FollowUp {
        bridge: OnceLock<Weak<SidecarBridgeSink>>,
        drained: AtomicBool,
    }
    impl ProviderEventSink for FollowUp {
        fn on_runtime_event(&self, _: Value) {}
        fn on_turn_completed(&self, _: &str, reason: Option<&str>) {
            assert_eq!(reason, Some("failed"));
            let bridge = self
                .bridge
                .get()
                .and_then(Weak::upgrade)
                .expect("live bridge");
            let mapper = bridge
                .mapper
                .try_lock()
                .expect("mapper available for next turn");
            mapper.emit_turn_started(self, "queued");
            self.drained.store(true, Ordering::Release);
        }
    }
    let sink = Arc::new(FollowUp {
        bridge: OnceLock::new(),
        drained: AtomicBool::new(false),
    });
    let bridge = SidecarBridgeSink::new("thread", sink.clone());
    assert!(sink.bridge.set(Arc::downgrade(&bridge)).is_ok());
    bridge.on_turn_completed("session", "turn", Some("failed"));
    assert!(sink.drained.load(Ordering::Acquire));
}

#[test]
fn sidecar_bridge_sink_forwards_requests_status_and_session_ref() {
    struct BridgeCaptureSink {
        events: Mutex<Vec<Value>>,
        session_refs: Mutex<Vec<String>>,
        statuses: Mutex<Vec<(ThreadStatus, ThreadAttention)>>,
    }
    impl ProviderEventSink for BridgeCaptureSink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.events).push(event);
        }
        fn on_session_ref(&self, session_ref: &str) {
            lock_unpoisoned(&self.session_refs).push(session_ref.to_owned());
        }
        fn on_status_change(&self, status: ThreadStatus, attention: ThreadAttention) {
            lock_unpoisoned(&self.statuses).push((status, attention));
        }
    }

    let capture = Arc::new(BridgeCaptureSink {
        events: Mutex::new(Vec::new()),
        session_refs: Mutex::new(Vec::new()),
        statuses: Mutex::new(Vec::new()),
    });
    let bridge = SidecarBridgeSink::new("thread-sc", capture.clone());
    let forwarded = [
        json!({"type":"request.opened","requestId":"req-1","requestType":"tool_user_input","payload":{"k":1}}),
        json!({"type":"request.resolved","requestId":"req-1","outcome":"accepted"}),
    ];
    for event in forwarded.clone() {
        bridge.on_runtime_event("s-1", event);
    }
    bridge.on_session_status("s-1", "working", Some("needs_approval"), Some("sdk-ref-1"));

    let events = lock_unpoisoned(&capture.events);
    assert_eq!(events.len(), 2);
    for (event, mut sent) in events.iter().zip(forwarded) {
        sent["threadId"] = json!("thread-sc");
        assert_eq!(*event, sent);
    }
    assert_eq!(
        *lock_unpoisoned(&capture.session_refs),
        vec!["sdk-ref-1".to_owned()]
    );
    assert_eq!(
        *lock_unpoisoned(&capture.statuses),
        vec![(ThreadStatus::Working, ThreadAttention::NeedsApproval)]
    );
}

#[test]
fn a_failed_codex_turn_says_why() {
    use super::*;
    struct Sink(Mutex<Vec<Value>>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.0).push(event);
        }
    }
    let sink = Sink(Mutex::new(Vec::new()));
    let mut mapper = CanonicalTurnMapper::new("host");
    let turn = |status: &str, info: Value| poracode_supervisor::codex_client::CodexTurn {
        id: "turn".into(),
        status: status.into(),
        error: Some("no luck".into()),
        raw: json!({"error": {"message": "no luck", "codexErrorInfo": info}}),
    };
    let rejected = json!({"httpConnectionFailed": {"httpStatusCode": 401}});
    emit_codex_turn_error(
        &mut mapper,
        &sink,
        &turn("failed", json!("usageLimitExceeded")),
    );
    // The same failure reported again within the turn is one row.
    emit_codex_turn_error(
        &mut mapper,
        &sink,
        &turn("failed", json!("usageLimitExceeded")),
    );
    // A later turn that fails the same way says so again.
    mapper.codex_items.errors_shown.clear();
    emit_codex_turn_error(&mut mapper, &sink, &turn("failed", rejected));
    emit_codex_turn_error(&mut mapper, &sink, &turn("interrupted", Value::Null));
    let error = json!({"type":"error", "threadId":"host", "message":"no luck"});
    let mut sign_in = error.clone();
    sign_in["reason"] = json!("auth_required");
    assert_eq!(*lock_unpoisoned(&sink.0), [error, sign_in]);
}

#[test]
fn a_codex_question_asks_for_attention_while_the_turn_runs() {
    use super::*;
    struct Sink(Mutex<Vec<(ThreadStatus, ThreadAttention)>>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, _: Value) {}
        fn on_status_change(&self, status: ThreadStatus, attention: ThreadAttention) {
            lock_unpoisoned(&self.0).push((status, attention));
        }
    }
    let sink = Sink(Mutex::new(Vec::new()));
    let mut mapper = CanonicalTurnMapper::new("host");
    note_reply_form(&mut mapper, &sink);
    note_reply_form(&mut mapper, &sink);
    assert!(mapper.codex_items.reply_pending);
    answer_reply_form(&mut mapper, &sink);
    answer_reply_form(&mut mapper, &sink);
    assert_eq!(
        *lock_unpoisoned(&sink.0),
        [
            (ThreadStatus::Working, ThreadAttention::NeedsReply),
            (ThreadStatus::Working, ThreadAttention::None),
        ]
    );
}
