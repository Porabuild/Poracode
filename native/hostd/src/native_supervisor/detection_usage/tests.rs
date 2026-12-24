use super::super::detection::status_cache::write_status_cache_atomic;
use super::super::providers::account_support::credential_support;
#[cfg(windows)]
use super::wsl_detection::is_wsl_provider_path;
use super::wsl_detection::{
    WslAgent, needs_probe, probe_distro, probe_installed_with, probe_sdk, probe_wsl_distro_batch,
    wsl_agents,
};
use super::*;

#[test]
fn gemini_startup_reuses_only_compatible_dynamic_inventory() {
    let cached = json!({
        "kind": "gemini", "installed": true, "version": "1.2.3", "authLogoutSupported": true,
        "executablePath": "fixture",
        "capabilities": { "models": [{ "id": "dynamic", "label": "Dynamic" }],
            "supportsResume": true }
    });
    let current = json!({
        "kind": "gemini", "installed": true, "version": "1.2.3",
        "executablePath": "fixture",
        "capabilities": { "models": [], "supportsResume": false }
    });
    let mut status = current.clone();
    reuse_gemini_startup_inventory(&mut status, std::slice::from_ref(&cached));
    assert_eq!(status["capabilities"]["models"][0]["id"], "dynamic");
    assert_eq!(status["capabilities"]["supportsResume"], false);
    assert_eq!(status["authLogoutSupported"], true);
    for (field, value) in [
        ("version", json!("2.0.0")),
        ("executablePath", json!("other")),
        ("installed", json!(false)),
    ] {
        let mut status = current.clone();
        status[field] = value;
        let original = status.clone();
        reuse_gemini_startup_inventory(&mut status, std::slice::from_ref(&cached));
        assert_eq!(status, original);
    }
    let mut status = current.clone();
    status.as_object_mut().expect("status").remove("version");
    reuse_gemini_startup_inventory(&mut status, std::slice::from_ref(&cached));
    assert_eq!(status["version"], "1.2.3");
    assert_eq!(status["capabilities"]["models"][0]["id"], "dynamic");
    let mut status = current;
    let mut cached = cached;
    cached["providerMetadata"] = json!({"authenticatedAs":"old@example.test"});
    cached["authState"] = json!("missing");
    status["authState"] = json!("authenticated");
    status["providerMetadata"] = json!({"authenticatedAs":"new@example.test"});
    reuse_gemini_startup_inventory(&mut status, std::slice::from_ref(&cached));
    assert_eq!(status["capabilities"]["models"], json!([]));
    assert_eq!(status["authState"], "authenticated");
    status["providerMetadata"] = cached["providerMetadata"].clone();
    reuse_gemini_startup_inventory(&mut status, &[cached]);
    assert_eq!(status["authState"], "unknown");
}

#[cfg(unix)]
#[test]
fn grok_startup_does_not_authenticate_but_refresh_can() {
    let dir = tempfile::tempdir().expect("tempdir");
    // The managed profile resolves under HOME. Isolate it without changing other tests' environment.
    if std::env::var_os("PORACODE_TEST_GROK_HOME").is_none() {
        let status = std::process::Command::new(std::env::current_exe().expect("test binary"))
            .arg("--exact")
            .arg(std::thread::current().name().expect("test name"))
            .env("HOME", dir.path())
            .env("PORACODE_TEST_GROK_HOME", dir.path())
            .status()
            .expect("run with isolated home");
        assert!(status.success());
        assert!(dir.path().join("grok-fixture.invoked").exists());
        return;
    }
    let root = PathBuf::from(std::env::var_os("PORACODE_TEST_GROK_HOME").unwrap());
    let bin = root.join("grok-fixture");
    let invoked = root.join("grok-fixture.invoked");
    crate::test_script::write_executable(
        &bin,
        "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.2.3; else echo invoked > \"$0.invoked\"; fi\n",
    );
    let spec = find_detection_spec("grok").expect("grok spec");
    let instance = ConfiguredAgentInstance {
        id: "fixture".to_owned(),
        kind: "grok:fixture".to_owned(),
        driver: "grok".to_owned(),
        binary: Some(bin.to_string_lossy().into_owned()),
        env: BTreeMap::from([
            (
                "GROK_HOME".to_owned(),
                dir.path().to_string_lossy().into_owned(),
            ),
            ("GROK_API_KEY".to_owned(), "fixture".to_owned()),
        ]),
        ..ConfiguredAgentInstance::default()
    };
    let env = super::super::providers::grok_profile::probe_env(dir.path(), &instance.id)
        .expect("profile");
    let home = Path::new(&env["GROK_HOME"]);
    assert!(home.starts_with(&root));
    let missing =
        probe_spec_instance_mode(spec, Some(&instance), None, Some(dir.path()), true, None);
    assert_eq!(missing["authState"], "missing");
    assert!(!invoked.exists());
    std::fs::create_dir_all(home).expect("profile home");
    std::fs::write(&env["GROK_AUTH_PATH"], r#"{"access_token":"fixture"}"#).expect("local login");
    let status =
        probe_spec_instance_mode(spec, Some(&instance), None, Some(dir.path()), true, None);
    assert_eq!(status["authState"], "authenticated");
    assert!(!invoked.exists());
    probe_spec_instance_mode(spec, Some(&instance), None, Some(dir.path()), false, None);
    assert!(invoked.exists());
}

#[cfg(unix)]
#[test]
fn gemini_startup_does_not_launch_acp_but_refresh_can() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = dir.path().join("gemini-fixture");
    let invoked = dir.path().join("gemini-fixture.invoked");
    crate::test_script::write_executable(
        &bin,
        "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.2.3; else echo invoked > \"$0.invoked\"; fi\n",
    );
    let spec = find_detection_spec("gemini").expect("gemini spec");
    let instance = ConfiguredAgentInstance {
        kind: "gemini:fixture".to_owned(),
        driver: "gemini".to_owned(),
        binary: Some(bin.to_string_lossy().into_owned()),
        env: BTreeMap::from([
            (
                "GEMINI_CLI_HOME".to_owned(),
                dir.path().to_string_lossy().into_owned(),
            ),
            (
                "CLOUDSDK_CONFIG".to_owned(),
                dir.path().to_string_lossy().into_owned(),
            ),
        ]),
        ..ConfiguredAgentInstance::default()
    };
    probe_spec_instance_mode(spec, Some(&instance), None, Some(dir.path()), true, None);
    assert!(!invoked.exists());
    probe_spec_instance_mode(spec, Some(&instance), None, Some(dir.path()), false, None);
    assert!(invoked.exists());
}

#[test]
fn claude_profile_probe_isolates_home_and_rejects_invalid_profiles() {
    let dir = tempfile::tempdir().expect("tempdir");
    let home = dir.path().join("claude-work");
    let settings = json!({
        "agentInstances": {
            "work": {
                "driver": "claude",
                "config": { "configDir": home, "env": { "claude_config_dir": "wrong" } }
            },
            "local": {
                "driver": "claude",
                "config": { "local": { "endpoint": "http://127.0.0.1:11434", "model": "fixture" } }
            },
            "invalid": { "driver": "claude", "config": {} }
        }
    });
    let instances = super::super::detection::providers::parse_configured_agent_instances(&settings);
    let work = instances
        .iter()
        .find(|i| i.kind == "claude:work")
        .expect("work");
    let launch = super::super::claude_profile::claude_profile_launch(
        dir.path(),
        &work.id,
        &work.claude_profile_config,
        &work.env,
        false,
    )
    .expect("profile");
    assert_eq!(launch.env["CLAUDE_CONFIG_DIR"], home.to_string_lossy());
    assert!(!launch.env.contains_key("claude_config_dir"));
    let spec = find_detection_spec("claude").expect("claude");
    let no_search_dirs = [];
    let status = probe_spec_instance(spec, Some(work), Some(&no_search_dirs), Some(dir.path()));
    assert_eq!(status["authState"], "unknown");
    assert!(!home.exists());
    let local = instances
        .iter()
        .find(|i| i.kind == "claude:local")
        .expect("local");
    let status = probe_spec_instance(spec, Some(local), Some(&no_search_dirs), Some(dir.path()));
    assert_eq!(status["authState"], "authenticated");
    assert_eq!(
        status["capabilities"]["models"],
        json!([{ "id": "fixture", "label": "fixture" }])
    );
    assert!(status.get("providerMetadata").is_none());
    assert!(status.get("loginCommand").is_none());
    let invalid = instances
        .iter()
        .find(|i| i.kind == "claude:invalid")
        .expect("invalid");
    let status = probe_spec_instance(spec, Some(invalid), Some(&no_search_dirs), Some(dir.path()));
    assert_eq!(status["installed"], false);
    assert_eq!(status["authState"], "unknown");
    assert!(status.get("executablePath").is_none());
}

#[test]
fn selected_probe_does_not_resolve_deleted_or_disabled_profiles() {
    let (_dir, svc) = test_service();
    svc.db
        .update_shared_settings(
            &json!({
                "agentInstances": {
                    "disabled": { "driver": "codex", "enabled": false },
                    "work": { "driver": "codex", "config": { "homeDir": "/fixture" } }
                },
                "disabledAgents": ["codex:work", "codex"]
            }),
            None,
            &svc.events,
        )
        .expect("settings");
    for kind in ["codex:disabled", "codex:deleted"] {
        let result = svc
            .probe_selected_agent(&json!({ "version": 1, "agentKind": kind }))
            .expect("probe");
        assert!(result["status"].is_null());
    }
    for kind in ["codex:work", "codex"] {
        let result = svc
            .probe_selected_agent(&json!({ "version": 1, "agentKind": kind }))
            .expect("probe");
        assert_eq!(result["status"]["authState"], "unknown");
        assert!(result["status"].get("executablePath").is_none());
    }
}

#[test]
fn codex_profile_probe_uses_its_own_home_and_no_host_credentials() {
    let dir = tempfile::tempdir().expect("tempdir");
    let home = dir.path().join("work");
    let settings = json!({
        "agentInstances": {
            "work": {
                "driver": "codex",
                "config": {
                    "homeDir": home,
                    "env": { "codex_home": "wrong", "openai_api_key": "wrong", "OTHER": "kept" }
                }
            },
            "local": {
                "driver": "codex",
                "config": { "local": { "model": "local-model" } }
            },
            "disabled": { "driver": "codex", "enabled": false }
        }
    });
    let instances = super::super::detection::providers::parse_configured_agent_instances(&settings);
    assert_eq!(instances.len(), 2);
    let work = instances
        .iter()
        .find(|i| i.kind == "codex:work")
        .expect("work");
    let env = codex_probe_env(work, dir.path()).expect("profile env");
    assert_eq!(env["CODEX_HOME"], home.to_string_lossy());
    assert_eq!(env["OPENAI_API_KEY"], "");
    assert_eq!(env["CODEX_API_KEY"], "");
    assert_eq!(env["CODEX_ACCESS_TOKEN"], "");
    assert_eq!(env["OTHER"], "kept");
    assert!(!env.contains_key("codex_home"));
    assert!(!env.contains_key("openai_api_key"));
    assert!(!home.exists());
    let local = instances
        .iter()
        .find(|i| i.kind == "codex:local")
        .expect("local");
    let local_env = codex_probe_env(local, dir.path()).expect("local env");
    assert_ne!(local_env["CODEX_HOME"], env["CODEX_HOME"]);
    assert_eq!(local_env["CODEX_OAUTH_TOKEN"], "");
    assert_eq!(local.codex_local_model.as_deref(), Some("local-model"));
    assert!(!instances.iter().any(|i| i.kind == "codex:disabled"));
}

#[test]
fn disabled_status_uses_static_model_catalogs() {
    for (kind, count) in [
        ("claude", 8),
        ("codex", 0),
        ("gemini", 0),
        ("copilot", 0),
        ("qwen", 1),
        ("qoder", 1),
        ("grok", 0),
        ("kimi", 0),
        ("muse", 7),
        ("antigravity", 0),
        ("commandcode", 0),
        ("opencode", 0),
        ("pi", 0),
        ("factory", 0),
        ("devin", 0),
        ("deepseek", 1),
        ("fx", 0),
    ] {
        let spec = find_detection_spec(kind).expect("known provider");
        let status = disabled_stub_status(kind, spec.label, Some(spec));
        assert_eq!(
            status["capabilities"]["models"]
                .as_array()
                .expect("models")
                .len(),
            count,
            "{kind}"
        );
        if kind == "claude" {
            assert_eq!(
                status["capabilities"]["defaultHiddenModels"],
                json!([
                    "claude-fable-5",
                    "claude-opus-4-8",
                    "claude-opus-4-7",
                    "claude-opus-4-6"
                ])
            );
        }
    }
}
use crate::native_supervisor::usage::USAGE_CACHE_VERSION;
use base64::Engine as _;
use std::io::Write;
use std::sync::mpsc;

fn test_service() -> (tempfile::TempDir, DetectionUsageService) {
    let dir = tempfile::tempdir().expect("tempdir");
    let svc = test_service_in(dir.path());
    (dir, svc)
}

fn test_service_in(path: &Path) -> DetectionUsageService {
    let db = Arc::new(EmbeddedDb::open(&path.join("state.sqlite")).expect("open db"));
    let events = Arc::new(EventBus::new());
    DetectionUsageService::new(path.to_path_buf(), db, events).with_search_path_override(Vec::new())
}

/// Keeps `getAgentStatuses` from starting a sweep under the test.
fn mark_discovery_started(svc: &DetectionUsageService, distros: &[&str]) {
    let mut startup = svc.startup_state.lock().unwrap();
    startup.native_started = true;
    startup
        .wsl_distros
        .extend(distros.iter().map(|distro| (*distro).to_owned()));
}

/// Recording is only accepted with a helper that has the model.
fn use_mock_hex(svc: &DetectionUsageService) {
    let (url, _) = crate::native_supervisor::hex_voice::lifecycle::tests::mock_hex(None);
    svc.hex_voice.use_mock_daemon(&url);
}

#[test]
fn latest_version_cache_expires_and_evicts_oldest_entries() {
    let now = Instant::now();
    let mut cache = HashMap::new();
    for i in 0..=LATEST_VERSION_MAX_ENTRIES {
        insert_latest_version_cache_entry(
            &mut cache,
            format!("package-{i}"),
            now + Duration::from_millis(i as u64),
            json!({}),
        );
    }
    assert_eq!(cache.len(), LATEST_VERSION_MAX_ENTRIES);
    assert!(!cache.contains_key("package-0"));
    insert_latest_version_cache_entry(
        &mut cache,
        "fresh".to_owned(),
        now + LATEST_VERSION_TTL + Duration::from_secs(1),
        json!({}),
    );
    assert_eq!(cache.len(), 1);
    assert!(cache.contains_key("fresh"));
}

#[cfg(unix)]
#[test]
fn probes_declarative_agent_detection_spec() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin_dir = dir.path().join("bin");
    fs::create_dir_all(&bin_dir).unwrap();
    let fake_bin = bin_dir.join("claude");
    crate::test_script::write_executable(&fake_bin, "#!/bin/sh\necho \"claude 2.1.42\"\n");

    let spec = find_detection_spec("claude").expect("claude spec exists");
    let status = probe_spec_native(spec, Some(&[bin_dir]));
    assert_eq!(status["kind"], "claude");
    assert_eq!(status["installed"], true);
    assert_eq!(status["version"], "2.1.42");

    let missing_dir = dir.path().join("empty-bin");
    fs::create_dir_all(&missing_dir).unwrap();
    let missing = probe_spec_native(spec, Some(&[missing_dir]));
    assert_eq!(missing["installed"], false);
    assert!(missing.get("version").is_none());
}

#[test]
fn usage_scanner_reads_cached_snapshots() {
    let dir = tempfile::tempdir().expect("tempdir");
    let cache_path = dir.path().join("cache/usage-cache.json");
    fs::create_dir_all(cache_path.parent().unwrap()).unwrap();
    fs::write(
        &cache_path,
        serde_json::to_string(&json!({
            "version": USAGE_CACHE_VERSION,
            "snapshots": [
                {
                    "providerId": "claude",
                    "status": "ok",
                    "windows": [],
                    "fetchedAt": 1_700_000_000_000u64,
                },
                {
                    "providerId": "codex",
                    "status": "ok",
                    "windows": [],
                    "fetchedAt": 1_700_000_000_000u64,
                }
            ]
        }))
        .unwrap(),
    )
    .unwrap();

    let svc = test_service_in(dir.path());
    svc.db
        .update_shared_settings(&json!({"usage": {"autoRefresh": false}}), None, &svc.events)
        .expect("disable background refresh");

    let all = svc
        .dispatch("getProviderUsage", &json!({}))
        .expect("getProviderUsage");
    assert_eq!(all["fromCache"], true);
    assert_eq!(all["snapshots"].as_array().unwrap().len(), 2);

    let filtered = svc
        .dispatch("getProviderUsage", &json!({ "providerIds": ["claude"] }))
        .expect("filtered usage");
    assert_eq!(filtered["snapshots"].as_array().unwrap().len(), 1);
    assert_eq!(filtered["snapshots"][0]["providerId"], "claude");
    svc.clean_shutdown();
}

#[test]
fn acp_registry_reads_cached_manifest_when_offline() {
    let (dir, mut svc) = test_service();
    svc.acp_registry_url = "http://127.0.0.1:1/offline-registry.json".to_owned();
    svc.acp_skip_warm_probe = true;
    let cache = dir.path().join("cache/acp-registry.json");
    fs::create_dir_all(cache.parent().unwrap()).unwrap();
    fs::write(
        &cache,
        serde_json::to_string(&json!({
            "version": "1.0.0",
            "agents": [{
                "id": "demo-acp",
                "name": "Demo ACP",
                "version": "0.5.0",
                "description": "Demo agent",
                "distribution": {
                    "npx": { "package": "@demo/acp" }
                }
            }]
        }))
        .unwrap(),
    )
    .unwrap();

    let listed = svc
        .dispatch("listAcpRegistry", &json!({}))
        .expect("listAcpRegistry");
    assert_eq!(listed["agents"][0]["id"], "demo-acp");

    let installed = svc
        .dispatch("installAcpRegistryAgent", &json!({ "agentId": "demo-acp" }))
        .expect("installAcpRegistryAgent");
    let arr = installed["installed"].as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["id"], "demo-acp");
    assert_eq!(arr[0]["adapterKind"], "acp-generic:demo-acp");

    let removed = svc
        .dispatch("removeAcpRegistryAgent", &json!({ "agentId": "demo-acp" }))
        .expect("removeAcpRegistryAgent");
    assert_eq!(removed["installed"].as_array().unwrap().len(), 0);
}

#[test]
fn listing_the_registry_brings_installed_agents_up_to_its_version() {
    let newer = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let serve_newer = Arc::clone(&newer);
    let (url, _) = crate::native_supervisor::usage::collectors::test_server::server(move |_| {
        if serve_newer.load(std::sync::atomic::Ordering::Acquire) {
            (
                200,
                r#"{"agents":[{"id":"demo-acp","name":"Demo ACP","version":"0.6.0",
                    "distribution":{"npx":{"package":"@demo/acp@0.6.0"}}}]}"#,
            )
        } else {
            (
                200,
                r#"{"agents":[{"id":"demo-acp","name":"Demo ACP","version":"0.5.0",
                    "distribution":{"npx":{"package":"@demo/acp@0.5.0"}}}]}"#,
            )
        }
    });
    let (_dir, mut svc) = test_service();
    svc.acp_registry_url = url;
    svc.acp_skip_warm_probe = true;
    svc.dispatch("installAcpRegistryAgent", &json!({ "agentId": "demo-acp" }))
        .expect("install");

    newer.store(true, std::sync::atomic::Ordering::Release);
    svc.dispatch("listAcpRegistry", &json!({})).expect("list");

    let (settings, _) = crate::settings_authority::read_compat_shared_object(None, Some(&svc.db))
        .expect("settings");
    assert_eq!(
        settings["acpRegistryInstalledAgents"]["demo-acp"]["installations"]["native"]["version"],
        "0.6.0"
    );
    assert_eq!(
        settings["agentInstances"]["demo-acp"]["config"]["args"],
        json!(["-y", "@demo/acp@0.6.0"])
    );
}

#[test]
fn hook_plugins_are_not_offered_and_never_claim_an_installation() {
    let (dir, svc) = test_service();
    let params = json!({ "agentKind": "codex", "env": { "kind": "native" } });
    for method in ["installAgentHookPlugin", "uninstallAgentHookPlugin"] {
        let error = svc.dispatch(method, &params).expect_err(method);
        assert!(error.contains("Nothing was changed"), "{error}");
    }
    assert!(!dir.path().join("agent-plugins").exists());
    let statuses = svc
        .dispatch("getAgentHookPluginStatuses", &params)
        .expect("statuses");
    assert_eq!(statuses[0]["supported"], json!(false));
    assert_eq!(statuses[0]["installed"], json!(false));
}

#[test]
fn hook_plugin_commands_edit_the_home_and_answer_with_the_status() {
    let (dir, mut svc) = test_service();
    let resources = dir.path().join("resources");
    let helpers = resources.join("wsl-helpers");
    let binary = helpers
        .join("hook")
        .join(crate::native_supervisor::mcp::mcp_relay_target_triple())
        .join(if cfg!(windows) {
            "poracode-hook.exe"
        } else {
            "poracode-hook"
        });
    for (path, text) in [
        (binary, "forwarder"),
        (resources.join("agent-plugins/grok/hook-spec.json"), "{}"),
        (
            resources.join("agent-plugins/grok/plugin.json"),
            r#"{"version":"9.0.0"}"#,
        ),
    ] {
        std::fs::create_dir_all(path.parent().expect("parent")).expect("layout");
        std::fs::write(path, text).expect("packaged file");
    }
    let home = dir.path().join("home");
    svc.helpers_dir = Some(helpers);
    svc.hook_home = Some(home.clone());
    let params = json!({ "agentKind": "grok", "env": { "kind": "native" } });
    let file = home.join(".grok/hooks/poracode-status.json");

    let installed = svc
        .dispatch("installAgentHookPlugin", &params)
        .expect("install");
    assert_eq!(installed["status"]["installed"], json!(true), "{installed}");
    assert_eq!(installed["status"]["version"], json!("9.0.0"));
    assert!(file.is_file());
    let statuses = svc
        .dispatch(
            "getAgentHookPluginStatuses",
            &json!({ "agentKind": "grok", "envs": [{ "kind": "native" }] }),
        )
        .expect("statuses");
    assert_eq!(statuses[0], installed["status"]);

    let removed = svc
        .dispatch("uninstallAgentHookPlugin", &params)
        .expect("uninstall");
    assert_eq!(removed["status"]["installed"], json!(false), "{removed}");
    assert!(!file.exists());
}

#[test]
fn probe_spec_native_emits_structured_mcp_scope_object() {
    for spec in AGENT_DETECTION_SPECS {
        let dir = tempfile::tempdir().expect("tempdir");
        let status = probe_spec_native(spec, Some(&[dir.path().to_path_buf()]));
        let mcp_scope = &status["capabilities"]["mcpScope"];
        assert!(
            mcp_scope.is_object(),
            "mcpScope must be an object for {}",
            spec.kind
        );
        let term = mcp_scope["terminal"]
            .as_str()
            .expect("mcpScope.terminal string");
        let gui = mcp_scope["gui"].as_str().expect("mcpScope.gui string");
        assert!(
            matches!(term, "none" | "launch" | "always"),
            "invalid mcpScope.terminal={term} for {}",
            spec.kind
        );
        assert!(
            matches!(gui, "none" | "launch" | "always"),
            "invalid mcpScope.gui={gui} for {}",
            spec.kind
        );
        assert!(
            status["capabilities"].get("supportsAcp").is_none(),
            "must not emit unknown supportsAcp key"
        );
        let modes = status["capabilities"]["presentationModes"]
            .as_array()
            .expect("presentationModes array");
        assert!(modes.iter().any(|v| v == "gui"));
    }
}

#[test]
fn superseded_discovery_waits_for_a_shared_probe_slot_without_launching() {
    let slots = Arc::new(DiscoveryProbeSlots::default());
    let cancelled = Arc::new(AtomicBool::new(false));
    let epoch = Arc::new(AtomicU64::new(1));
    let permits: Vec<_> = (0..SWEEP_MAX_CONCURRENCY)
        .map(|_| slots.acquire(&cancelled, &epoch, 1).expect("slot"))
        .collect();
    let (started_tx, started_rx) = mpsc::channel();
    let (result_tx, result_rx) = mpsc::channel();
    let worker_slots = Arc::clone(&slots);
    let worker_cancelled = Arc::clone(&cancelled);
    let worker_epoch = Arc::clone(&epoch);
    let worker = thread::spawn(move || {
        started_tx.send(()).expect("started");
        let admitted = worker_slots
            .acquire(&worker_cancelled, &worker_epoch, 1)
            .is_some();
        result_tx.send(admitted).expect("result");
    });
    started_rx.recv().expect("worker started");
    assert!(result_rx.recv_timeout(Duration::from_millis(50)).is_err());
    epoch.store(2, Ordering::Release);
    slots.wake_waiters();
    assert!(
        !result_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("worker returned")
    );
    worker.join().expect("worker joined");
    drop(permits);
    assert!(slots.acquire(&cancelled, &epoch, 2).is_some());
}

#[test]
fn get_agent_statuses_triggers_background_discovery_and_publishes_events() {
    let (_dir, svc) = test_service();
    let (_sub_id, rx) = svc.events.subscribe_v3(true);
    let initial = svc
        .dispatch("getAgentStatuses", &json!({ "wslDistros": [] }))
        .expect("getAgentStatuses");
    assert!(initial["windows"].is_array());
    assert!(initial["wsl"].is_array());

    let mut saw_windows = false;
    let mut saw_wsl = false;
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    while !(saw_windows && saw_wsl) {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for background discovery events"
        );
        if let Ok(msg) = rx.recv_timeout(remaining) {
            let val = match msg {
                crate::events::BusMessage::Shared(_, v)
                | crate::events::BusMessage::Desktop(_, v) => v,
                crate::events::BusMessage::TerminalOutput(_) => continue,
            };
            match val["type"].as_str() {
                Some("windows-agent-statuses") => {
                    let statuses = val["statuses"].as_array().expect("windows statuses array");
                    assert_eq!(statuses.len(), AGENT_DETECTION_SPECS.len());
                    saw_windows = true;
                }
                Some("wsl-agent-statuses") => {
                    assert!(val["statuses"].is_array());
                    saw_wsl = true;
                }
                _ => {}
            }
        }
    }
}

#[test]
fn every_spec_emits_non_empty_models_with_id_and_label() {
    let dir = tempfile::tempdir().expect("tempdir");
    for spec in AGENT_DETECTION_SPECS {
        let status = probe_spec_native(spec, Some(&[dir.path().to_path_buf()]));
        let models = status["capabilities"]["models"]
            .as_array()
            .expect("models array");
        if spec.default_models.is_empty() {
            assert!(
                models.is_empty(),
                "expected dynamic-only uninstalled spec {} to omit placeholder models",
                spec.kind
            );
        } else {
            assert!(
                !models.is_empty(),
                "expected non-empty models for {}",
                spec.kind
            );
        }
        for model in models {
            assert!(
                model["id"].as_str().is_some_and(|s| !s.is_empty()),
                "model id missing for {}",
                spec.kind
            );
            assert!(
                model["label"].as_str().is_some_and(|s| !s.is_empty()),
                "model label missing for {}",
                spec.kind
            );
        }
        if spec.auth_logout_supported {
            assert_eq!(status["authLogoutSupported"], json!(true));
            assert!(status["capabilities"].get("authLogoutSupported").is_none());
        }
    }
}

#[test]
fn parse_codex_model_list_response_filters_humanizes_and_sorts_efforts() {
    let parsed = super::super::detection::providers::codex::parse_codex_model_list_response(&[
        json!({
            "id": "gpt-hidden",
            "displayName": "Hidden Model",
            "hidden": true,
            "isDefault": false,
            "defaultReasoningEffort": "low",
            "supportedReasoningEfforts": [{ "reasoningEffort": "low" }],
        }),
        json!({
            "id": "gpt-5.4-mini",
            "displayName": "GPT-5.4 Mini",
            "hidden": false,
            "isDefault": false,
            "defaultReasoningEffort": "medium",
            "supportedReasoningEfforts": [
                { "reasoningEffort": "high" },
                { "reasoningEffort": "low" }
            ],
        }),
        json!({
            "id": "gpt-5.5",
            "displayName": "Codex Next",
            "hidden": false,
            "isDefault": false,
            "defaultReasoningEffort": "medium",
            "supportedReasoningEfforts": [
                { "reasoningEffort": "xhigh" },
                { "reasoningEffort": "high" },
                { "reasoningEffort": "medium" },
                { "reasoningEffort": "low" }
            ],
        }),
    ]);

    let models = parsed.models;
    assert_eq!(models.len(), 2);
    assert_eq!(models[0]["id"], json!("gpt-5.5"));
    assert_eq!(models[0]["label"], json!("Codex Next"));
    assert_eq!(models[1]["id"], json!("gpt-5.4-mini"));
    assert_eq!(models[1]["label"], json!("5.4 Mini"));
    assert_eq!(
        parsed.efforts.as_deref(),
        Some(
            ["low", "medium", "high", "xhigh"]
                .map(str::to_owned)
                .as_slice()
        )
    );
    assert_eq!(parsed.default_effort.as_deref(), Some("high"));
    let model_efforts = parsed.model_efforts.as_ref().expect("modelEfforts");
    assert_eq!(
        model_efforts.get("gpt-5.4-mini"),
        Some(&json!(["low", "high"]))
    );
    assert!(!model_efforts.contains_key("gpt-5.5"));
}

#[test]
fn cancelled_discovery_sweep_does_not_overwrite_cache_or_accepted_statuses() {
    let (_dir, svc) = test_service();
    let sentinel = vec![json!({
        "kind": "claude",
        "label": "Claude Code",
        "installed": true,
        "capabilities": { "models": [] },
    })];
    {
        let mut guard = svc.accepted_statuses.lock().expect("lock");
        *guard = (sentinel.clone(), Vec::new());
    }
    svc.discovery_cancelled.store(true, Ordering::Release);
    let (win, _wsl) = run_native_discovery_sweep(
        &svc.base_dir,
        &svc.db,
        svc.settings.as_deref(),
        &svc.events,
        &svc.discovery_cancelled,
        &svc.discovery_epoch,
        &svc.accepted_statuses,
        &svc.status_cache_complete,
        &svc.sweep_commit_lock,
        &svc.probe_slots,
        None,
        true,
        true,
        false,
        None,
        None,
        1,
        "agent-detected",
        None,
    );
    assert_eq!(win, sentinel);
    assert!(!super::super::detection::status_cache::status_cache_path_for(&svc.base_dir).exists());
}

#[test]
fn commandcode_and_deepseek_specs_do_not_match_generic_system_binaries() {
    let cc = find_detection_spec("commandcode").expect("commandcode spec");
    assert_eq!(cc.binaries, &["command-code"]);
    let dsh = find_detection_spec("deepseek").expect("deepseek spec");
    assert_eq!(dsh.binaries, &["dsh"]);

    #[cfg(windows)]
    {
        let sys_dir = PathBuf::from(r"C:\Windows\System32");
        let status = probe_spec_native(cc, Some(&[sys_dir]));
        assert_eq!(status["installed"], json!(false));
    }
}

#[test]
fn probe_spec_native_emits_full_update_metadata() {
    let dir = tempfile::tempdir().expect("tempdir");
    let empty = [dir.path().to_path_buf()];

    let claude = find_detection_spec("claude").expect("claude");
    let claude_status = probe_spec_native(claude, Some(&empty));
    assert_eq!(
        claude_status["update"]["builtIn"],
        json!({ "binary": "claude", "args": ["update"] })
    );
    assert_eq!(
        claude_status["update"]["winget"],
        json!("Anthropic.ClaudeCode")
    );

    let grok = find_detection_spec("grok").expect("grok");
    let grok_status = probe_spec_native(grok, Some(&empty));
    assert_eq!(grok_status["update"]["npm"], json!("@xai-official/grok"));
    assert_eq!(
        grok_status["update"]["preferPackageManagerOnWindows"],
        json!(["npm-global"])
    );
    assert_eq!(
        grok_status["update"]["windowsNpmInstallArgs"],
        json!(["--allow-scripts=@xai-official/grok"])
    );

    let kimi = find_detection_spec("kimi").expect("kimi");
    let kimi_status = probe_spec_native(kimi, Some(&empty));
    assert!(kimi_status["update"]["installer"]["windows"]["binary"].is_string());
    assert!(kimi_status["update"]["installer"]["posix"]["binary"].is_string());
}

#[cfg(windows)]
#[test]
fn probes_windows_cmd_shim_and_extracts_version() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin_dir = dir.path().join("npm");
    fs::create_dir_all(&bin_dir).unwrap();
    let shim = bin_dir.join("codex.cmd");
    fs::write(&shim, "@echo off\r\necho codex-cli 0.99.4\r\n").unwrap();

    let spec = find_detection_spec("codex").expect("codex");
    let status = probe_spec_native(spec, Some(&[bin_dir]));
    assert_eq!(status["installed"], json!(true));
    assert_eq!(status["version"], json!("0.99.4"));
    assert!(
        status["executablePath"]
            .as_str()
            .is_some_and(|p| p.ends_with("codex.cmd"))
    );
}

#[test]
fn opencode_installers_stay_in_the_supported_protocol_window() {
    let spec = find_detection_spec("opencode").expect("registered");
    for installer in [spec.installer_windows, spec.installer_posix] {
        let (_, args) = installer.expect("platform installer");
        assert!(args.iter().any(|arg| arg.contains("@opencode/cli@^2.4.1")));
    }
}

#[test]
fn extract_semver_like_handles_various_cli_version_formats() {
    assert_eq!(
        extract_semver_like("2.1.348 (Claude Code)").as_deref(),
        Some("2.1.348")
    );
    assert_eq!(extract_semver_like("agy/1.5.32").as_deref(), Some("1.5.32"));
    assert_eq!(
        extract_semver_like("kimi, version 2.10.1").as_deref(),
        Some("2.10.1")
    );
    assert_eq!(
        extract_semver_like("v1.0.112-beta.1").as_deref(),
        Some("1.0.112-beta.1")
    );
    assert_eq!(
        extract_semver_like(
            "GitHub Copilot CLI 1.0.128.\nRun 'copilot update' to check for updates."
        )
        .as_deref(),
        Some("1.0.128")
    );
    assert_eq!(extract_semver_like("(v1.2.3).").as_deref(), Some("1.2.3"));
}

#[test]
fn release_lookup_matches_the_installer_channel() {
    let muse = find_detection_spec("muse").expect("muse");
    assert_eq!(
        muse.latest_version_urls,
        ["https://api.meta.ai/muse-code/channels/muse-stable"]
    );
    let grok = find_detection_spec("grok").expect("grok");
    let native = resolve_update_command_with_install_path(grok, None, None, "windows", false);
    let feed = |status: Value| {
        release_spec(*grok, Some(&status), native.as_ref()).map(|spec| spec.latest_version_urls[0])
    };
    assert_eq!(feed(json!({"installed":true})), None);
    assert_eq!(
        feed(json!({"installed":true,"version":"1.0.116"})),
        Some("https://x.ai/cli/stable")
    );
    assert_eq!(
        feed(json!({"envKind":"windows","installed":true,"version":"2.0.25"})),
        Some("https://x.ai/cli/unified/latest-windows")
    );
    assert_eq!(
        feed(json!({"envKind":"wsl","installed":true,"version":"2.0.25"})),
        Some("https://x.ai/cli/unified/latest")
    );
    assert_eq!(
        feed(json!({"installed":true,"runtimeVariants":{"acp":{"installed":false}}})),
        Some("https://x.ai/cli/unified/latest")
    );
    for (path, expected) in [
        ("/opt/homebrew/Caskroom/grok-build/bin/grok", "brew"),
        (
            "/usr/lib/node_modules/@xai-official/grok/bin/grok",
            "npm-global",
        ),
        ("/home/me/.grok/bin/grok", "built-in"),
    ] {
        let plan = resolve_update_command_with_install_path(
            grok,
            Some("/usr/local/bin/grok"),
            Some(path),
            "posix",
            false,
        )
        .expect("update plan");
        assert_eq!(plan.strategy, expected, "{path}");
    }
}

#[test]
fn resolve_update_command_respects_windows_pm_precedence_winget_pnpm_bun_and_installers() {
    let grok = find_detection_spec("grok").expect("grok");
    let grok_npm_win = resolve_update_command_with_install_path(
        grok,
        Some(r"C:\Users\me\AppData\Roaming\npm\grok.cmd"),
        None,
        "windows",
        false,
    )
    .expect("grok npm windows");
    assert_eq!(grok_npm_win.strategy, "npm-global");
    assert_eq!(
        grok_npm_win.args,
        vec![
            "install",
            "-g",
            "@xai-official/grok@latest",
            "--allow-scripts=@xai-official/grok"
        ]
    );

    let grok_native_win = resolve_update_command_with_install_path(
        grok,
        Some(r"C:\Users\me\.grok\bin\grok.exe"),
        None,
        "windows",
        false,
    )
    .expect("grok built-in");
    assert_eq!(grok_native_win.strategy, "built-in");

    let claude = find_detection_spec("claude").expect("claude");
    let claude_winget = resolve_update_command_with_install_path(
        claude,
        Some(r"C:\Users\me\AppData\Local\Microsoft\WinGet\Links\claude.exe"),
        Some(
            r"C:\Users\me\AppData\Local\Microsoft\WinGet\Packages\Anthropic.ClaudeCode\claude.exe",
        ),
        "windows",
        true,
    )
    .expect("claude winget");
    assert_eq!(claude_winget.strategy, "winget");
    assert_eq!(claude_winget.binary, "winget");

    let kimi = find_detection_spec("kimi").expect("kimi");
    let kimi_inst = resolve_update_command_with_install_path(
        kimi,
        Some(r"C:\Users\me\.kimi-code\bin\kimi.exe"),
        None,
        "windows",
        false,
    )
    .expect("kimi installer");
    assert_eq!(kimi_inst.strategy, "installer");
    assert_eq!(kimi_inst.binary, "powershell.exe");

    let gemini = find_detection_spec("gemini").expect("gemini");
    let gemini_pnpm = resolve_update_command_with_install_path(
        gemini,
        Some(r"C:\Users\me\AppData\Local\pnpm\gemini.cmd"),
        None,
        "windows",
        false,
    )
    .expect("gemini pnpm");
    assert_eq!(gemini_pnpm.strategy, "pnpm-global");

    let cc = find_detection_spec("commandcode").expect("commandcode");
    let cc_builtin = resolve_update_command_with_install_path(
        cc,
        Some(r"C:\Users\me\.bun\bin\command-code.exe"),
        None,
        "windows",
        false,
    )
    .expect("cc built-in");
    assert_eq!(cc_builtin.strategy, "built-in");
    let cc_bun = resolve_update_command_with_install_path(
        cc,
        Some(r"C:\Users\me\.bun\bin\command-code.exe"),
        None,
        "windows",
        true,
    )
    .expect("cc bun fallback");
    assert_eq!(cc_bun.strategy, "bun-global");
}

#[test]
fn an_update_installs_into_the_npm_prefix_the_launcher_came_from() {
    let spec = find_detection_spec("commandcode").expect("commandcode");
    let update = |env_kind| {
        resolve_update_command_with_install_path(
            spec,
            Some("/usr/local/bin/command-code"),
            Some("/opt/node-18/lib/node_modules/command-code/dist/index.mjs"),
            env_kind,
            false,
        )
        .expect("update")
    };
    assert_eq!(
        update("posix").command_line(),
        "npm install -g command-code@latest --prefix /opt/node-18"
    );
    assert_eq!(update("wsl").strategy, "built-in");
}

#[test]
fn preview_upgrades_use_the_installer_instead_of_the_legacy_update_channel() {
    use crate::native_supervisor::detection::providers::requires_channel_install;
    let spec = find_detection_spec("qwen").unwrap();
    for (version, expected) in [
        (Some("0.31.0"), "installer"),
        (Some("1.0.0-preview.2"), "built-in"),
    ] {
        let plan = resolve_update_command_with_install_path(
            spec,
            None,
            None,
            "windows",
            requires_channel_install(spec.kind, version),
        )
        .unwrap();
        assert_eq!(plan.strategy, expected);
    }
}

#[test]
fn update_falls_back_on_builtin_failure_or_unchanged_version() {
    let qwen = find_detection_spec("qwen").expect("qwen");
    let primary = UpdateCommandPlan {
        binary: "qwen".to_owned(),
        args: vec!["update".to_owned()],
        strategy: "built-in",
    };
    let fallback = resolve_shared_update_command(qwen, None, "posix", true, false).unwrap();
    assert_eq!(fallback.strategy, "installer");

    // Built-in exits 0 without changing version when verify_built_in_version_change = true.
    let mut called = Vec::new();
    let res = update_run::run_update(
        qwen,
        &primary,
        Some(&fallback),
        Some("1.0.0"),
        |plan| {
            called.push(plan.strategy);
            (true, format!("ran {}", plan.strategy))
        },
        || Some("1.0.0".to_owned()),
        None,
    );
    assert_eq!(called, vec!["built-in", "installer"]);
    assert_eq!(res["ok"], json!(true));
    assert_eq!(res["strategy"], json!("installer"));

    // Both primary and fallback fail -> combined error tail.
    let res_fail = update_run::run_update(
        qwen,
        &primary,
        Some(&fallback),
        Some("1.0.0"),
        |plan| (false, format!("{} err", plan.strategy)),
        || Some("1.0.0".to_owned()),
        None,
    );
    assert_eq!(res_fail["ok"], json!(false));
    assert_eq!(res_fail["strategy"], json!("installer"));
    let err_out = res_fail["output"].as_str().unwrap();
    assert!(err_out.contains("Built-in updater failed (qwen update):"));
    assert!(
        err_out.contains("Fallback updater failed (sh -c curl -fsSL https://qwen-code.oss-accelerate.aliyuncs.com/install.sh | bash):")
    );
}

#[test]
fn version_window_and_url_body_parsing_match_update_resolver() {
    let picked = pick_latest_version_in_window(
        ["1.0.0", "2.1.3-beta.1", "2.0.5", "3.0.0", "invalid"],
        Some("2.0.0"),
        Some(3),
    );
    assert_eq!(picked.as_deref(), Some("2.0.5"));

    assert_eq!(
        parse_version_from_url_body(r#"{"version":"v1.2.3"}"#).as_deref(),
        Some("1.2.3")
    );
    assert_eq!(
        parse_version_from_url_body(r#"{"tag_name":"v2.4.0"}"#).as_deref(),
        Some("2.4.0")
    );
    assert_eq!(
        parse_version_from_url_body("v0.5.1\n").as_deref(),
        Some("0.5.1")
    );
    assert_eq!(
        parse_version_from_url_body(r#"{"latest":"1.0.0-preview.2"}"#).as_deref(),
        Some("1.0.0-preview.2")
    );
    assert_eq!(parse_version_from_url_body("<html>login</html>"), None);
    assert_eq!(parse_version_from_url_body("404 Not Found"), None);
    assert_eq!(
        parse_version_from_url_body(r#"{"name":"not a version"}"#),
        None
    );
}

#[test]
fn get_latest_agent_version_uses_wsl_cache_when_wsl_distro_is_provided() {
    let (_dir, svc) = test_service();
    {
        let mut guard = svc.accepted_statuses.lock().unwrap();
        guard.0.push(json!({
            "kind": "claude",
            "envKind": "windows",
            "installed": true,
            "version": "1.0.0",
        }));
        guard.1.push(json!({
            "kind": "claude",
            "envKind": "wsl",
            "wslDistro": "Ubuntu",
            "installed": true,
            "version": "9.9.9",
            "executablePath": "/home/user/.local/bin/claude",
        }));
    }
    let found = svc
        .find_cached_status("claude", "wsl", Some("Ubuntu"))
        .expect("cached wsl status");
    assert_eq!(found["version"], json!("9.9.9"));
    let latest = svc
        .get_latest_agent_version(&json!({ "agentKind": "nonexistent", "wslDistro": "Ubuntu" }))
        .unwrap();
    assert_eq!(latest["source"], json!("unknown"));
}

#[test]
fn get_latest_agent_version_supports_url_and_npm_window_over_local_http() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    let handle = thread::spawn(move || {
        for _ in 0..1 {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut req_buf = [0u8; 1024];
            let _ = stream.read(&mut req_buf);
            let body = r#"{"versions":{"1.0.0":{},"1.2.0":{},"2.0.0":{},"1.5.0-rc.1":{}}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });
    let (_dir, svc) = test_service();
    let body = svc
        .fetch_text_with_limit(
            &format!("http://{addr}/pkg"),
            "application/json",
            256 * 1024,
        )
        .expect("local fetch");
    let parsed: Value = serde_json::from_str(&body).unwrap();
    let picked = pick_latest_version_in_window(
        parsed["versions"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str),
        Some("1.0.0"),
        Some(2),
    );
    assert_eq!(picked.as_deref(), Some("1.2.0"));
    handle.join().unwrap();
}

#[test]
fn hex_voice_releases_audio_bytes_on_completion_failure_and_cancellation() {
    let (_dir, svc) = test_service();
    use_mock_hex(&svc);
    let mut wav = Vec::with_capacity(44 + 4096);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&((36 + 4096) as u32).to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&16_000u32.to_le_bytes());
    wav.extend_from_slice(&32_000u32.to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&4096u32.to_le_bytes());
    wav.resize(44 + 4096, 0x2Au8);
    let wav_b64 = base64::engine::general_purpose::STANDARD.encode(&wav);

    // 1. Finish (either "done" if hex exists or "unavailable" error if not) releases buffer
    svc.dispatch("hexVoice", &json!({ "action": "begin", "id": "job-fin" }))
        .unwrap();
    svc.dispatch(
        "hexVoice",
        &json!({ "action": "append", "id": "job-fin", "offset": 0, "audioBase64": wav_b64 }),
    )
    .unwrap();
    assert!(
        svc.hex_jobs.lock().unwrap()["job-fin"]
            .audio_bytes
            .capacity()
            > 0
    );
    svc.dispatch("hexVoice", &json!({ "action": "finish", "id": "job-fin" }))
        .unwrap();
    for _ in 0..30 {
        if svc.hex_jobs.lock().unwrap()["job-fin"].is_terminal() {
            break;
        }
        svc.dispatch("hexVoice", &json!({ "action": "wait", "id": "job-fin" }))
            .unwrap();
    }
    {
        let jobs = svc.hex_jobs.lock().unwrap();
        let job = &jobs["job-fin"];
        assert!(job.audio_bytes.is_empty());
        assert_eq!(job.audio_bytes.capacity(), 0);
        assert!(job.is_terminal());
    }

    // 2. Invalid WAV on finish also transitions to error and releases buffer
    let bad_b64 = base64::engine::general_purpose::STANDARD.encode(vec![0x11u8; 1024]);
    svc.dispatch("hexVoice", &json!({ "action": "begin", "id": "job-bad" }))
        .unwrap();
    svc.dispatch(
        "hexVoice",
        &json!({ "action": "append", "id": "job-bad", "offset": 0, "audioBase64": bad_b64 }),
    )
    .unwrap();
    let bad_res = svc
        .dispatch("hexVoice", &json!({ "action": "finish", "id": "job-bad" }))
        .unwrap();
    assert_eq!(bad_res["kind"], "error");
    {
        let jobs = svc.hex_jobs.lock().unwrap();
        let job = &jobs["job-bad"];
        assert_eq!(job.phase, "error");
        assert!(job.audio_bytes.is_empty());
        assert_eq!(job.audio_bytes.capacity(), 0);
    }

    // 3. Cancel releases buffer immediately
    svc.dispatch("hexVoice", &json!({ "action": "begin", "id": "job-can" }))
        .unwrap();
    svc.dispatch(
        "hexVoice",
        &json!({ "action": "append", "id": "job-can", "offset": 0, "audioBase64": wav_b64 }),
    )
    .unwrap();
    svc.dispatch("hexVoice", &json!({ "action": "cancel", "id": "job-can" }))
        .unwrap();
    {
        let jobs = svc.hex_jobs.lock().unwrap();
        let job = &jobs["job-can"];
        assert!(job.cancelled);
        assert!(job.audio_bytes.is_empty());
        assert_eq!(job.audio_bytes.capacity(), 0);
    }
}

#[test]
fn hex_jobs_account_cache_and_acp_auth_ops_are_bounded() {
    let (_dir, svc) = test_service();
    use_mock_hex(&svc);

    // Bound hex_jobs via dispatch and verify TTL pruning
    for i in 0..(HEX_JOBS_MAX_ENTRIES + 8) {
        let id = format!("job-{i}");
        svc.dispatch("hexVoice", &json!({ "action": "begin", "id": id }))
            .unwrap();
        svc.dispatch("hexVoice", &json!({ "action": "cancel", "id": id }))
            .unwrap();
    }
    {
        let mut jobs = svc.hex_jobs.lock().unwrap();
        assert!(
            jobs.len() <= HEX_JOBS_MAX_ENTRIES,
            "hex_jobs exceeded cap: {}",
            jobs.len()
        );
        if let Some(first) = jobs.values_mut().next() {
            first.updated_at_ms = 1;
        }
        let now = HEX_JOB_TERMINAL_TTL_MS + 1000;
        prune_hex_jobs(&mut jobs, now);
        assert!(jobs.values().all(|j| j.updated_at_ms != 1));
    }

    // Bound account_cache by max entries and TTL
    {
        let mut cache = svc.account_cache.lock().unwrap();
        for i in 0..(ACCOUNT_CACHE_MAX_ENTRIES + 10) {
            insert_account_cache_entry(
                &mut cache,
                format!("agent-{i}"),
                1000 + i as u128,
                json!({ "account": format!("user-{i}") }),
            );
        }
        assert_eq!(cache.len(), ACCOUNT_CACHE_MAX_ENTRIES);
        assert!(!cache.contains_key("agent-0"));
        insert_account_cache_entry(
            &mut cache,
            "fresh".to_owned(),
            1000 + ACCOUNT_CACHE_TTL_MS + 500,
            json!({}),
        );
        assert_eq!(cache.len(), 1);
        assert!(cache.contains_key("fresh"));
    }

    // Bound acp_auth_ops by max entries and TTL, setting cancel flag on eviction
    {
        let mut ops = svc.acp_auth_ops.lock().unwrap();
        let first_flag = Arc::new(AtomicBool::new(false));
        insert_acp_auth_op(&mut ops, "op-0".to_owned(), 1000, Arc::clone(&first_flag));
        for i in 1..(ACP_AUTH_OPS_MAX_ENTRIES + 5) {
            insert_acp_auth_op(
                &mut ops,
                format!("op-{i}"),
                1000 + i as u128,
                Arc::new(AtomicBool::new(false)),
            );
        }
        assert_eq!(ops.len(), ACP_AUTH_OPS_MAX_ENTRIES);
        assert!(first_flag.load(Ordering::Acquire));

        let stale_flag = Arc::new(AtomicBool::new(false));
        insert_acp_auth_op(
            &mut ops,
            "op-fresh".to_owned(),
            1000 + ACP_AUTH_OP_TTL_MS + 500,
            stale_flag,
        );
        assert_eq!(ops.len(), 1);
        assert!(ops.contains_key("op-fresh"));
    }
}

#[test]
fn cached_terminal_logins_disable_background_updates() {
    let (dir, mut svc) = test_service();
    let cached = json!({
        "kind": "commandcode:work",
        "authMethods": [
            {"type": "terminal", "env": {"KEEP": "1"}},
            {"type": "envVar"}
        ],
    });
    assert!(write_status_cache_atomic(dir.path(), &[cached], &[]));
    svc.preload_caches();
    let guard = svc.accepted_statuses.lock().unwrap();
    let methods = &guard.0[0]["authMethods"];
    assert_eq!(
        methods[0]["env"],
        json!({"KEEP":"1","COMMANDCODE_SKIP_UPDATES":"1"})
    );
    assert!(methods[1].get("env").is_none());
}

#[test]
fn get_agent_statuses_filters_cached_wsl_distros_and_normalizes_legacy_field() {
    let (dir, mut svc) = test_service();
    let ubuntu_status = json!({
        "kind": "claude",
        "label": "Claude Code",
        "installed": true,
        "authState": "unknown",
        "capabilities": { "models": [{ "id": "default", "label": "Default" }] },
        "envKind": "wsl",
        "envDistro": "Ubuntu",
    });
    let legacy_debian_status = json!({
        "kind": "codex",
        "label": "Codex",
        "installed": true,
        "authState": "unknown",
        "capabilities": { "models": [{ "id": "default", "label": "Default" }] },
        "envKind": "wsl",
        "wslDistro": "Debian",
    });
    write_status_cache_atomic(dir.path(), &[], &[ubuntu_status, legacy_debian_status]);
    svc.preload_caches();
    mark_discovery_started(&svc, &["Ubuntu", "Debian"]);

    let ubuntu_only = svc
        .dispatch("getAgentStatuses", &json!({ "wslDistros": ["Ubuntu"] }))
        .expect("getAgentStatuses Ubuntu");
    let wsl_ubuntu = ubuntu_only["wsl"].as_array().expect("wsl array");
    assert_eq!(wsl_ubuntu.len(), 1);
    assert_eq!(wsl_ubuntu[0]["envDistro"], json!("Ubuntu"));

    let empty_wsl = svc
        .dispatch("getAgentStatuses", &json!({ "wslDistros": [] }))
        .expect("getAgentStatuses empty");
    assert_eq!(empty_wsl["wsl"].as_array().expect("wsl array").len(), 0);

    let cached_debian = svc
        .find_cached_status("codex", "wsl", Some("Debian"))
        .expect("legacy normalized debian entry");
    assert_eq!(cached_debian["envDistro"], json!("Debian"));
}

#[test]
fn cancelling_discovery_leaves_later_discovery_and_refreshes_running() {
    let (_dir, svc) = test_service();
    let svc = Arc::new(svc);
    let held: Vec<_> = (0..SWEEP_MAX_CONCURRENCY)
        .map(|_| {
            svc.probe_slots
                .acquire(&svc.discovery_cancelled, &svc.discovery_epoch, 0)
                .expect("probe slot")
        })
        .collect();
    let refreshing = Arc::clone(&svc);
    let refresh = std::thread::spawn(move || {
        refreshing.refresh_agent_statuses(&json!({
            "wslDistros": [],
            "scope": {"agentKinds": ["claude"], "envs": [{"kind": "native"}]}
        }))
    });
    std::thread::sleep(Duration::from_millis(200));

    svc.cancel_agent_discovery().expect("cancel");
    drop(held);
    let refreshed = refresh.join().expect("join").expect("refresh");
    assert!(
        refreshed["windows"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row["kind"] == "claude")),
        "{refreshed}"
    );

    svc.get_agent_statuses(&json!({ "wslDistros": [] }))
        .expect("statuses");
    assert!(svc.startup_state.lock().unwrap().native_started);
}

#[test]
fn an_account_without_a_file_comes_from_the_detected_status() {
    let (_dir, svc) = test_service();
    let account = |svc: &DetectionUsageService| {
        svc.dispatch("resolveAgentAccount", &json!({ "agentKind": "copilot" }))
            .expect("account")
    };
    assert_eq!(account(&svc), json!({}));

    svc.accepted_statuses.lock().unwrap().0 = vec![json!({
        "kind": "copilot",
        "installed": true,
        "providerMetadata": { "authenticatedAs": "dev@example.test" }
    })];

    assert_eq!(
        account(&svc),
        json!({ "account": { "authenticatedAs": "dev@example.test" } })
    );
}

#[test]
fn scoped_discovery_cannot_promote_a_partial_inventory() {
    let (dir, svc) = test_service();
    svc.accepted_statuses
        .lock()
        .unwrap()
        .0
        .push(json!({"kind":"fixture"}));
    svc.refresh_agent_statuses(&json!({
        "wslDistros": [],
        "scope": {"agentKinds":["fixture-other"], "envs":[{"kind":"native"}]}
    }))
    .expect("scoped refresh");
    assert!(!svc.status_cache_complete.load(Ordering::Acquire));
    assert!(!super::super::detection::status_cache::status_cache_path_for(dir.path()).exists());
}

#[test]
fn get_agent_statuses_preserves_live_status_over_disk_snapshot() {
    let (dir, mut svc) = test_service();
    let cached = json!({"kind": "claude", "authState": "unknown"});
    write_status_cache_atomic(dir.path(), std::slice::from_ref(&cached), &[]);
    svc.preload_caches();
    mark_discovery_started(&svc, &["Ubuntu", "Debian"]);
    let live = json!({"kind": "claude", "authState": "authenticated"});
    svc.accepted_statuses.lock().unwrap().0 = vec![live.clone()];
    let response = svc.get_agent_statuses(&json!({"wslDistros": []})).unwrap();
    assert_eq!(response["windows"], json!([live]));
    assert_eq!(response["fromCache"], true);
    assert_eq!(
        svc.accepted_statuses.lock().unwrap().0[0]["authState"],
        "authenticated"
    );
}

#[test]
fn refresh_agent_statuses_emits_agent_detected_for_full_and_updated_for_scoped() {
    let (_dir, svc) = test_service();
    {
        let mut guard = svc.accepted_statuses.lock().unwrap();
        guard.1.push(json!({
            "kind": "claude",
            "label": "Claude Code",
            "installed": true,
            "authState": "unknown",
            "capabilities": { "models": [{ "id": "default", "label": "Default" }] },
            "envKind": "wsl",
            "envDistro": "Ubuntu",
        }));
    }

    let (_sub_id, rx) = svc.events.subscribe_v3(true);

    // Full (unscoped) refresh must emit "agent-detected" and preserve cached WSL statuses
    // when wslDistros is empty.
    let full_resp = svc
        .dispatch("refreshAgentStatuses", &json!({ "wslDistros": [] }))
        .expect("unscoped refreshAgentStatuses");
    assert_eq!(full_resp["wsl"].as_array().expect("wsl").len(), 0);
    let native = full_resp["windows"].as_array().expect("native discovery");
    assert!(!native.is_empty());
    assert!(native.iter().all(|status| status["installed"] == false));
    assert_eq!(
        svc.accepted_statuses.lock().unwrap().1.len(),
        1,
        "unscoped windows-only refresh must not wipe cached WSL distros"
    );

    let mut saw_detected = false;
    let mut saw_unexpected_updated = false;
    let mut saw_windows_bulk = false;
    let mut saw_wsl_bulk = false;
    while let Ok(msg) = rx.try_recv() {
        let val = match msg {
            crate::events::BusMessage::Shared(_, v) | crate::events::BusMessage::Desktop(_, v) => v,
            crate::events::BusMessage::TerminalOutput(_) => continue,
        };
        match val["type"].as_str() {
            Some("agent-detected") => saw_detected = true,
            Some("agent-status-updated") => saw_unexpected_updated = true,
            Some("windows-agent-statuses") => saw_windows_bulk = true,
            Some("wsl-agent-statuses") => saw_wsl_bulk = true,
            _ => {}
        }
    }
    assert!(saw_detected, "expected agent-detected events");
    assert!(
        !saw_unexpected_updated,
        "unscoped refreshAgentStatuses must not emit agent-status-updated"
    );
    assert!(saw_windows_bulk, "expected windows-agent-statuses");
    assert!(saw_wsl_bulk, "expected wsl-agent-statuses");

    // Scoped native-only refresh must emit "agent-status-updated" and omit "wsl-agent-statuses".
    let scoped_resp = svc
        .dispatch(
            "refreshAgentStatuses",
            &json!({
                "wslDistros": [],
                "scope": {
                    "agentKinds": ["claude"],
                    "envs": [{ "kind": "native" }],
                },
            }),
        )
        .expect("scoped refreshAgentStatuses");
    assert!(scoped_resp["windows"].is_array());

    let mut saw_updated = false;
    let mut saw_unexpected_detected = false;
    let mut saw_scoped_windows = false;
    let mut saw_unexpected_wsl = false;
    while let Ok(msg) = rx.try_recv() {
        let val = match msg {
            crate::events::BusMessage::Shared(_, v) | crate::events::BusMessage::Desktop(_, v) => v,
            crate::events::BusMessage::TerminalOutput(_) => continue,
        };
        match val["type"].as_str() {
            Some("agent-status-updated") => {
                assert_eq!(val["status"]["kind"], json!("claude"));
                saw_updated = true;
            }
            Some("agent-detected") => saw_unexpected_detected = true,
            Some("windows-agent-statuses") => saw_scoped_windows = true,
            Some("wsl-agent-statuses") => saw_unexpected_wsl = true,
            _ => {}
        }
    }
    assert!(saw_updated, "expected agent-status-updated event");
    assert!(
        !saw_unexpected_detected,
        "scoped refreshAgentStatuses must not emit agent-detected"
    );
    assert!(saw_scoped_windows, "expected windows-agent-statuses");
    assert!(
        !saw_unexpected_wsl,
        "native-only scoped refresh must not emit wsl-agent-statuses"
    );
}

#[cfg(windows)]
#[test]
fn wsl_provider_paths_reject_interop_and_shell_results() {
    assert!(is_wsl_provider_path("/home/user/.local/bin/codex"));
    assert!(is_wsl_provider_path("/usr/local/bin/codex"));
    assert!(!is_wsl_provider_path("/mnt/c/Users/user/codex.exe"));
    assert!(!is_wsl_provider_path("codex"));
    assert!(!is_wsl_provider_path("codex\nmalformed"));
}

#[cfg(windows)]
#[test]
fn probe_wsl_distro_batch_emits_env_distro_and_rejects_invalid_distro() {
    let claude = [WslAgent::builtin(
        find_detection_spec("claude").expect("claude spec"),
    )];
    let disabled: BTreeSet<String> = ["claude".to_owned()].into_iter().collect();
    let searched = std::cell::Cell::new(false);
    let no_wsl = |_: &str, _: &str| {
        searched.set(true);
        None
    };

    let env = BTreeMap::new();
    let invalid = probe_wsl_distro_batch("-invalid", &claude, &disabled, &env, &no_wsl);
    assert!(invalid.is_empty());

    let valid = probe_wsl_distro_batch("Ubuntu", &claude, &disabled, &env, &no_wsl);
    assert_eq!(valid.len(), 1);
    assert_eq!(valid[0]["envKind"], json!("wsl"));
    assert_eq!(valid[0]["envDistro"], json!("Ubuntu"));
    assert!(valid[0].get("wslDistro").is_none());
    assert!(!searched.get(), "a disabled agent is not looked for");
}

#[test]
fn scoped_refresh_does_not_bump_epoch_or_poison_startup_wsl_state() {
    let (_dir, svc) = test_service();
    let initial_epoch = svc.discovery_epoch.load(Ordering::Acquire);
    let _ = svc
        .dispatch(
            "refreshAgentStatuses",
            &json!({
                "wslDistros": [],
                "scope": {
                    "agentKinds": ["claude"],
                    "envs": [{ "kind": "native" }, { "kind": "wsl", "distro": "Ubuntu" }],
                },
            }),
        )
        .expect("scoped refreshAgentStatuses");

    assert_eq!(svc.discovery_epoch.load(Ordering::Acquire), initial_epoch);
    let startup = svc.startup_state.lock().unwrap();
    assert!(!startup.native_started);
    assert!(!startup.wsl_distros.contains("Ubuntu"));
}

#[test]
fn wsl_only_sweep_skips_writing_empty_windows_disk_cache() {
    let (dir, svc) = test_service();
    let cache_path = dir.path().join("cache").join("agent-status-cache.json");
    assert!(!cache_path.exists());

    let (windows_out, wsl_out) = run_native_discovery_sweep(
        &svc.base_dir,
        &svc.db,
        svc.settings.as_deref(),
        &svc.events,
        &svc.discovery_cancelled,
        &svc.discovery_epoch,
        &svc.accepted_statuses,
        &svc.status_cache_complete,
        &svc.sweep_commit_lock,
        &svc.probe_slots,
        None,
        false,
        true,
        false,
        None,
        Some(Vec::new()),
        0,
        "agent-detected",
        None,
    );
    assert!(windows_out.is_empty());
    assert!(wsl_out.is_empty());
    assert!(!cache_path.exists());
}

#[test]
fn normalize_cached_wsl_status_migrates_legacy_key_and_removes_it() {
    let legacy = json!({ "kind": "claude", "envKind": "wsl", "wslDistro": "Ubuntu" });
    let norm = normalize_cached_wsl_status(legacy);
    assert_eq!(norm["envDistro"], json!("Ubuntu"));
    assert!(norm.get("wslDistro").is_none());

    let null_env = json!({
        "kind": "codex",
        "envKind": "wsl",
        "envDistro": null,
        "wslDistro": "Debian",
    });
    let norm_null = normalize_cached_wsl_status(null_env);
    assert_eq!(norm_null["envDistro"], json!("Debian"));
    assert!(norm_null.get("wslDistro").is_none());
}

/// Removing a top-level key of a login file signs that provider out, so only
/// providers whose entries are separate credentials may be listed or edited.
#[test]
fn credential_management_is_limited_to_providers_with_keyed_stores() {
    let (_dir, service) = test_service();
    for kind in ["claude", "codex", "grok"] {
        // `list` never writes, so a regression here cannot touch a real login.
        let error = service
            .manage_agent_credentials(&json!({ "agentKind": kind, "action": "list" }))
            .expect_err("login files are not credential lists");
        assert_eq!(
            error,
            "This provider does not support credential management."
        );
    }
    for kind in ["opencode", "fx"] {
        assert!(credential_support(kind).is_some());
    }
    // Profiles keep their own accounts, so they do not inherit this.
    assert!(credential_support("opencode:work").is_none());
    let error = service
        .manage_agent_credentials(&json!({ "agentKind": "opencode", "action": "remove" }))
        .expect_err("removal needs a credential");
    assert_eq!(error, "A credential is required.");
}

#[test]
fn a_slow_version_probe_still_reports_the_version() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin_dir = dir.path().join("npm");
    fs::create_dir_all(&bin_dir).unwrap();
    // A busy machine can take several seconds to start a CLI.
    #[cfg(windows)]
    fs::write(
        bin_dir.join("codex.cmd"),
        "@echo off\r\nping -n 5 127.0.0.1 >nul\r\necho codex-cli 0.99.4\r\n",
    )
    .unwrap();
    #[cfg(unix)]
    crate::test_script::write_executable(
        &bin_dir.join("codex"),
        "#!/bin/sh\nsleep 4\necho codex-cli 0.99.4\n",
    );
    let spec = find_detection_spec("codex").expect("codex");
    let status = probe_spec_native(spec, Some(&[bin_dir]));
    assert_eq!(status["version"], json!("0.99.4"));
}

#[test]
fn wsl_detection_covers_profiles_and_custom_agents_as_the_distro_runs_them() {
    let dir = tempfile::tempdir().expect("root");
    let settings = json!({"agentInstances": {
        "work": {"id": "work", "driver": "codex", "displayName": "Work", "config": {"homeDir": "~/.codex-work"}},
        "custom": {"id": "custom", "driver": "acp-generic", "config": {"environmentCommands": {
            "native": {"binary": "C:/agents/custom.exe"},
            "wsl": {"Ubuntu": {"binary": "/opt/custom/agent", "version": "2.1.0"}}
        }}},
        "private": {"id": "private", "driver": "claude", "config": {"configDir": "~/.claude-private"}}
    }});
    let instances = configured_agent_instances_in(dir.path(), &settings, Some("Ubuntu"));
    let scope: BTreeSet<String> = ["codex:work", "acp-generic:custom", "claude:private"]
        .into_iter()
        .map(str::to_owned)
        .collect();
    let agents = wsl_agents(&[], instances, Some(&scope));
    let script = std::cell::RefCell::new(String::new());
    let run = |distro: &str, text: &str| {
        assert_eq!(distro, "Ubuntu");
        text.clone_into(&mut script.borrow_mut());
        // Blocks answer in the order they finish.
        let index = |needle: &str| {
            let block = text
                .split("\n( ")
                .find(|b| b.contains(needle))
                .expect("block");
            let start = block.find("__PORA_").expect("marker") + "__PORA_".len();
            block[start..].split('|').next().expect("index").to_owned()
        };
        Some(format!(
            "__PORA_{}|1|/opt/custom/agent||unknown\n__PORA_{}|1|/usr/bin/codex|codex-cli 0.150.0|unknown\n",
            index("'/opt/custom/agent'"),
            index("command -v 'codex'"),
        ))
    };

    let rows = probe_wsl_distro_batch("Ubuntu", &agents, &BTreeSet::new(), &BTreeMap::new(), &run);

    let row = |kind: &str| rows.iter().find(|row| row["kind"] == kind);
    let work = row("codex:work").expect("codex profile row");
    assert_eq!(work["label"], "Work");
    assert_eq!(work["installed"], true);
    assert_eq!(work["version"], "0.150.0");
    assert_eq!(work["executablePath"], "/usr/bin/codex");
    assert_eq!(work["envKind"], "wsl");
    assert_eq!(work["envDistro"], "Ubuntu");
    let custom = row("acp-generic:custom").expect("custom agent row");
    assert_eq!(custom["installed"], true);
    assert_eq!(custom["version"], "2.1.0");
    assert_eq!(custom["executablePath"], "/opt/custom/agent");
    assert_eq!(custom["capabilities"]["presentationModes"], json!(["gui"]));
    // This provider's profiles cannot launch in a distribution.
    assert!(row("claude:private").is_none());
    let script = script.into_inner();
    assert!(!script.contains("C:/agents"), "{script}");
    assert!(!script.contains("auth.json"), "{script}");
}

#[test]
fn wsl_detection_searches_the_login_shell_path_and_sees_its_keys() {
    let spec = find_detection_spec("codex").expect("codex spec");
    let agents = [WslAgent::builtin(spec)];
    let login_env = BTreeMap::from([
        (
            "PATH".to_owned(),
            "/home/u/.linuxbrew/bin:/mnt/c/npm:/home/u/.local/share/pnpm".to_owned(),
        ),
        (spec.auth_env_vars[0].to_owned(), "secret-key".to_owned()),
    ]);
    let script = std::cell::RefCell::new(String::new());
    let run = |_: &str, text: &str| {
        text.clone_into(&mut script.borrow_mut());
        Some("__PORA_0|1|/home/u/.linuxbrew/bin/codex|0.150.0|unknown\n".to_owned())
    };

    let rows = probe_wsl_distro_batch("Ubuntu", &agents, &BTreeSet::new(), &login_env, &run);

    let script = script.into_inner();
    assert!(
        script.contains("PATH='/home/u/.linuxbrew/bin:/home/u/.local/share/pnpm':\"$PATH\""),
        "{script}"
    );
    assert!(!script.contains("secret-key"), "{script}");
    assert_eq!(rows[0]["authState"], "authenticated");
}

#[test]
fn an_installed_wsl_agent_is_probed_inside_its_distribution() {
    let spec = find_detection_spec("claude").expect("claude spec");
    let agents = [WslAgent::builtin(spec)];
    let login_env = BTreeMap::from([("HOME".to_owned(), "/home/u".to_owned())]);
    let distro = probe_distro("Ubuntu", login_env).expect("probe distro");
    let base = tempfile::tempdir().expect("root");
    let mut row = json!({
        "kind": "claude",
        "installed": true,
        "executablePath": "/home/u/.local/bin/claude",
        "envKind": "wsl",
        "envDistro": "Ubuntu",
    });
    assert!(needs_probe(&agents[0], &row, &BTreeSet::new()));
    assert!(!needs_probe(
        &agents[0],
        &row,
        &BTreeSet::from(["claude".to_owned()])
    ));

    probe_installed_with(
        &agents[0],
        &mut row,
        &distro,
        base.path(),
        |_, bin, _, _, _| {
            assert_eq!(bin, Some(Path::new("/home/u/.local/bin/claude")));
            assert_eq!(
                crate::native_supervisor::detection::binary::user_home_dir(),
                Some(PathBuf::from(r"\\wsl.localhost\Ubuntu\home\u"))
            );
            Some(ProviderStatusOverlay {
                auth_state: Some("authenticated".to_owned()),
                ..ProviderStatusOverlay::default()
            })
        },
    );

    assert_eq!(row["authState"], "authenticated");
    assert_eq!(row["envDistro"], "Ubuntu");
    assert!(crate::native_supervisor::detection::probe_scope::current().is_none());
}

#[test]
fn codex_config_defaults_come_from_the_profile_config_toml() {
    let (_root, service) = test_service();
    let home = tempfile::tempdir().expect("codex home");
    fs::write(
        home.path().join("config.toml"),
        "model = \"gpt-5.5\"\nmodel_reasoning_effort = \"high\"\n\
         plan_mode_reasoning_effort = \"medium\"\n\
         [agents]\ndefault_subagent_model = \"mini\"\n\
         default_subagent_reasoning_effort = \"low\"\nmax_threads = 4\n",
    )
    .expect("config");
    service
        .db
        .update_shared_settings(
            &json!({"agentInstances": {"work": {
                "id": "work",
                "driver": "codex",
                "config": {"homeDir": home.path()},
            }}}),
            None,
            &service.events,
        )
        .expect("settings");

    let result = service
        .get_agent_config_defaults(&json!({"agentKind": "codex:work"}))
        .expect("defaults");

    assert_eq!(
        result["defaults"],
        json!({
            "subagentModel": "mini",
            "subagentReasoningEffort": "low",
            "maxSubagents": "4",
            "planModeReasoningEffort": "medium",
            "parentModel": "gpt-5.5",
            "parentReasoningEffort": "high",
        })
    );
}

#[test]
fn an_update_detects_every_agent_on_the_same_executable_again() {
    let (_root, service) = test_service();
    service
        .db
        .update_shared_settings(
            &json!({"agentInstances": {"work": {"id": "work", "driver": "codex"}}}),
            None,
            &service.events,
        )
        .expect("settings");
    let row = |kind: &str, path: &str| json!({"kind": kind, "installed": true, "executablePath": path, "version": "1.0.0"});
    service.accepted_statuses.lock().expect("statuses").0 = vec![
        row("codex", "/bin/codex"),
        row("codex:work", "/bin/codex"),
        row("claude", "/bin/claude"),
    ];

    service.reprobe_installation("codex:work", "posix", None);

    let rows = service
        .accepted_statuses
        .lock()
        .expect("statuses")
        .0
        .clone();
    let of = |kind: &str| {
        rows.iter()
            .find(|row| row["kind"] == kind)
            .expect("row")
            .clone()
    };
    // Nothing is on the test's empty search path, so a fresh probe says so.
    assert_eq!(of("codex")["installed"], false);
    assert_eq!(of("codex:work")["installed"], false);
    assert_eq!(of("claude"), row("claude", "/bin/claude"));
    assert_eq!(
        base_detection_spec("codex:work").map(|spec| spec.kind),
        Some("codex")
    );
}

#[test]
fn only_an_agent_held_to_reading_offers_a_read_only_workspace() {
    let offering: Vec<_> = AGENT_DETECTION_SPECS
        .iter()
        .filter(|spec| {
            build_spec_capabilities(spec)["supportsReadOnlyOneShotWorkspace"] == json!(true)
        })
        .map(|spec| spec.kind)
        .collect();
    assert_eq!(offering, ["claude"]);
    // Rows cached without the flag are probed again, for profiles too.
    for kind in ["claude", "claude:work"] {
        assert!(
            !crate::native_supervisor::detection::status_cache::is_status_cache_entry_compatible(
                kind, 96
            )
        );
    }
}

#[test]
fn a_probed_profile_offers_the_models_its_settings_add() {
    let settings = json!({"agentInstances":{"glm":{"driver":"claude", "label":"GLM",
        "config":{"configDir":"~/p", "models":[{"id":"glm-5.2", "label":"GLM 5.2"}]}}}});
    let instance =
        crate::native_supervisor::detection::providers::parse_configured_agent_instances(&settings)
            .remove(0);
    let mut status = json!({"capabilities":{}});
    apply_probe_overlay(
        &mut status,
        ProviderStatusOverlay::default(),
        Some(&instance),
    );
    assert_eq!(status["kind"], json!(instance.kind));
    let models = status["capabilities"]["models"].as_array().unwrap();
    assert!(models.contains(&json!({"id":"glm-5.2", "label":"GLM 5.2"})));
}

#[test]
fn a_distribution_is_asked_for_an_sdk_even_without_the_cli() {
    let spec = find_detection_spec("grok").expect("grok spec");
    let login_env = BTreeMap::from([("HOME".to_owned(), "/home/u".to_owned())]);
    let distro = probe_distro("Ubuntu", login_env).expect("probe distro");
    let mut row = json!({"kind": "grok", "installed": false, "envKind": "wsl"});

    probe_sdk(
        &WslAgent::builtin(spec),
        &mut row,
        &distro,
        |kind, row, _| {
            assert_eq!(kind, "grok");
            let scope = crate::native_supervisor::detection::probe_scope::current();
            assert_eq!(scope.expect("inside the distribution").name, "Ubuntu");
            row["installed"] = json!(true);
        },
    );

    assert_eq!(row["installed"], true);
}

#[test]
fn a_seeded_inventory_shows_until_the_session_has_its_own() {
    let (dir, svc) = test_service();
    let installed = dir.path().join("installed-app");
    let rows = [json!({
        "kind": "claude", "installed": true, "version": "2.1.0",
        "providerMetadata": { "authenticatedAs": "someone@example.test" },
        "capabilities": { "models": [{ "id": "opus", "label": "Opus" }] },
    })];
    assert!(write_status_cache_atomic(&installed, &rows, &[]));
    let seed = super::super::detection::status_cache::status_cache_path_for(&installed);

    svc.seed_statuses(&seed, false);
    let response = svc.get_agent_statuses(&json!({})).expect("statuses");
    assert_eq!(response["windows"].as_array().map(Vec::len), Some(1));
    assert_eq!(response["windows"][0]["version"], "2.1.0");
    assert_eq!(response["fromCache"], false, "discovery still has to run");

    let (_dir, mock) = test_service();
    mock.seed_statuses(&seed, true);
    let shown = mock.accepted_statuses.lock().expect("statuses").0.clone();
    assert_eq!(shown[0]["installed"], true);
    assert_eq!(shown[0]["label"], "Claude Code");
    assert_eq!(shown[0]["capabilities"]["models"][0]["id"], "opus");
    assert!(shown[0].get("providerMetadata").is_none());

    let own_root = tempfile::tempdir().expect("tempdir");
    assert!(write_status_cache_atomic(
        own_root.path(),
        &[json!({ "kind": "codex", "installed": true })],
        &[]
    ));
    let own = test_service_in(own_root.path());
    own.seed_statuses(&seed, false);
    let kept = own.accepted_statuses.lock().expect("statuses").0.clone();
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0]["kind"], "codex");
}

#[test]
fn wsl_install_path_follows_the_symlink_with_a_quoted_readlink() {
    let seen = std::cell::RefCell::new(String::new());
    let resolved = resolve_wsl_install_path("/home/a b/.npm/bin/it's", &|script| {
        *seen.borrow_mut() = script.to_owned();
        Some("/usr/lib/node_modules/x/bin.js\n".to_owned())
    });
    assert_eq!(resolved.as_deref(), Some("/usr/lib/node_modules/x/bin.js"));
    assert!(seen.borrow().starts_with("readlink -f -- '"));
    assert!(!seen.borrow().contains("a b/.npm/bin/it's"));
}

#[test]
fn wsl_install_path_is_empty_when_lookup_fails_or_is_unchanged() {
    assert_eq!(resolve_wsl_install_path("/usr/bin/x", &|_| None), None);
    assert_eq!(
        resolve_wsl_install_path("/usr/bin/x", &|_| Some("\n".into())),
        None
    );
    assert_eq!(
        resolve_wsl_install_path("/usr/bin/x", &|_| Some("/usr/bin/x\n".into())),
        None
    );
}
