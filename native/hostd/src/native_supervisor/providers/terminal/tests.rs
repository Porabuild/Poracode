use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use poracode_supervisor::acp_client::{HttpHeader, McpServer};
use serde_json::{Value, json};

use poracode_supervisor::ThreadStatus;
use tempfile::TempDir;

use super::{
    Distro, HookCommand, SessionIds, SessionScope, TerminalArgv, TerminalAttach,
    TerminalLaunchRequest, TerminalSession, is_session_id, terminal_provider,
};
use crate::native_supervisor::user_mcp::{UserMcpServer, UserMcpTransport};
use crate::native_supervisor::wsl_launch::WslTarget;

fn scope_at(home: &Path) -> SessionScope {
    let home = home.to_string_lossy().into_owned();
    SessionScope {
        cwd: project(),
        command: String::new(),
        env: ["HOME", "USERPROFILE", "APPDATA"]
            .map(|key| (key.to_owned(), home.clone()))
            .into(),
        wsl: false,
        distro: None,
    }
}

fn project() -> String {
    if cfg!(windows) {
        "C:\\work\\myApp".to_owned()
    } else {
        "/work/myApp".to_owned()
    }
}

fn launch_session(
    provider: &str,
    session: TerminalSession<'_>,
    scope: &SessionScope,
) -> TerminalArgv {
    let terminal = terminal_provider(provider).expect("terminal provider");
    (terminal.argv)(&TerminalLaunchRequest {
        config: &json!({}),
        cli_version: &|| None,
        browser_tools: false,
        user_servers: &[],
        agent_settings: &Value::Null,
        model_pinned: false,
        hooked: false,
        session,
        scope,
    })
}

fn stored_ids(provider: &str, scope: &SessionScope) -> Vec<String> {
    let SessionIds::Stored(store) = &terminal_provider(provider).expect("provider").session_ids
    else {
        panic!("{provider} has no session store");
    };
    let mut ids: Vec<String> = (store.list)(scope)
        .expect("readable store")
        .iter()
        .filter_map(|session| (store.claim)(scope, session))
        .collect();
    ids.sort();
    ids
}

fn write(path: PathBuf, content: impl AsRef<[u8]>) {
    std::fs::create_dir_all(path.parent().expect("parent")).expect("directories");
    std::fs::write(path, content).expect("session file");
}

fn launch_with(provider: &str, config: Value, agent_settings: Value, pinned: bool) -> TerminalArgv {
    let terminal = terminal_provider(provider).expect("terminal provider");
    (terminal.argv)(&TerminalLaunchRequest {
        config: &config,
        cli_version: &|| None,
        browser_tools: false,
        user_servers: &[],
        agent_settings: &agent_settings,
        model_pinned: pinned,
        hooked: false,
        session: TerminalSession::Fresh,
        scope: &SessionScope {
            cwd: String::new(),
            command: String::new(),
            env: Default::default(),
            wsl: false,
            distro: None,
        },
    })
}

fn launch(provider: &str, config: Value) -> TerminalArgv {
    launch_with(provider, config, Value::Null, false)
}

fn args(provider: &str, config: Value) -> Vec<String> {
    launch(provider, config).options
}

fn has(args: &[String], expected: &[&str]) -> bool {
    args.windows(expected.len())
        .any(|window| window == expected)
}

#[test]
fn every_provider_honours_the_saved_model_and_effort() {
    for (provider, expected) in [
        (
            "antigravity",
            &["--model", "model-x", "--effort", "high"][..],
        ),
        ("claude", &["--model", "model-x", "--effort", "high"]),
        (
            "codex",
            &["-m", "model-x", "-c", "model_reasoning_effort=\"high\""],
        ),
        ("commandcode", &["--model", "model-x", "--effort", "high"]),
        ("copilot", &["--model", "model-x", "--effort", "high"]),
        ("devin", &["--model", "model-x"]),
        ("fx", &["--model", "model-x", "--effort", "high"]),
        ("gemini", &["--model", "model-x"]),
        ("grok", &["-m", "model-x", "--reasoning-effort", "high"]),
        ("kimi", &["-m", "model-x"]),
        (
            "muse",
            &["--model", "model-x", "--reasoning-effort", "high"],
        ),
        ("pi", &["--model", "model-x", "--thinking", "high"]),
        ("qoder", &["--model", "model-x"]),
        ("qwen", &["--model", "model-x"]),
    ] {
        let args = args(provider, json!({"model":"model-x","effort":"high"}));
        assert!(has(&args, expected), "{provider}: {args:?}");
    }
}

#[test]
fn an_orchestrator_takes_its_effort_through_its_planner() {
    use crate::native_supervisor::detection::providers::antigravity::{
        AntigravityVariant, build_antigravity_model_capabilities,
    };
    let variant = |model: &str, label: &str, effort: Option<&str>| AntigravityVariant {
        model: model.to_owned(),
        label: Some(label.to_owned()),
        effort: effort.map(str::to_owned),
        cli_model: model.to_owned(),
        provider: None,
    };
    build_antigravity_model_capabilities(&[
        variant("planner-neon", "Gemini 4 Neon", Some("High")),
        variant("row-neon", "Orchestrator (Neon)", None),
    ]);
    let args = args("antigravity", json!({"model":"row-neon","effort":"high"}));
    let settings = r#"{"orchestrator":{"planner":"Gemini 4 Neon (High)"}}"#;
    assert!(
        has(&args, &["--model", "row-neon", "--settings", settings]),
        "{args:?}"
    );
    assert!(!args.contains(&"--effort".to_owned()), "{args:?}");
}

#[test]
fn a_fast_toggle_that_is_a_sibling_model_launches_it() {
    for (model, fast, expected) in [
        ("model-x", true, "model-x-build-fast"),
        ("model-x-build-fast", false, "model-x"),
    ] {
        let args = args("grok", json!({"model":model,"fast":fast}));
        assert!(has(&args, &["-m", expected]), "{args:?}");
    }
}

#[test]
fn plan_mode_reaches_every_provider_that_takes_it_at_launch() {
    for (provider, expected) in [
        ("antigravity", &["--mode", "plan"][..]),
        ("claude", &["--permission-mode", "plan"]),
        ("commandcode", &["--permission-mode", "plan"]),
        ("copilot", &["--plan"]),
        ("devin", &["--permission-mode", "normal"]),
        ("gemini", &["--approval-mode=plan"]),
        ("kimi", &["--plan"]),
        ("qoder", &["--permission-mode", "plan"]),
        ("qwen", &["--permission-mode", "plan"]),
    ] {
        let args = args(provider, json!({"mode":"plan","approvalPolicy":"never"}));
        assert!(has(&args, expected), "{provider}: {args:?}");
    }
    assert!(
        !args("kimi", json!({"mode":"plan","approvalPolicy":"never"})).contains(&"--yolo".into())
    );
}

#[test]
fn a_restrictive_approval_choice_is_not_widened() {
    for (provider, policy, expected) in [
        (
            "antigravity",
            "accept-edits",
            &["--mode", "accept-edits"][..],
        ),
        ("claude", "default", &["--permission-mode", "default"]),
        ("codex", "untrusted", &["-a", "untrusted"]),
        ("commandcode", "default", &["--permission-mode", "default"]),
        ("devin", "smart", &["--permission-mode", "smart"]),
        ("muse", "read-only", &["--permission-profile", ":read-only"]),
        ("muse", "untrusted", &["--approval-mode", "untrusted"]),
        ("qoder", "default", &["--permission-mode", "default"]),
        ("qwen", "default", &["--permission-mode", "default"]),
    ] {
        let args = args(provider, json!({"approvalPolicy":policy}));
        assert!(has(&args, expected), "{provider}: {args:?}");
    }
    for provider in ["gemini", "grok", "kimi", "copilot"] {
        let args = args(provider, json!({"approvalPolicy":"default"}));
        assert!(
            !args
                .iter()
                .any(|arg| arg.contains("yolo") || arg == "--auto" || arg == "--always-approve"),
            "{provider}: {args:?}"
        );
    }
    assert_eq!(
        launch("fx", json!({"approvalPolicy":"ask"})).env["FX_PERMISSION_MODE"],
        "ask"
    );
}

#[test]
fn claude_session_flags_and_context_window() {
    let launch = launch(
        "claude",
        json!({"model":"claude-opus-4-8","effort":"xHigh","contextSize":"1m",
            "fast":true,"workflows":true,"approvalPolicy":"auto"}),
    );
    assert_eq!(
        launch.options,
        [
            "--model",
            "claude-opus-4-8[1m]",
            "--effort",
            "xhigh",
            "--allow-dangerously-skip-permissions",
            "--permission-mode",
            "auto",
            "--settings",
            r#"{"ultracode":true,"fastMode":true}"#,
            "--chrome",
        ]
    );
    assert_eq!(launch.env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"], "1000000");

    // A custom model's suffix is part of its id.
    let custom = args(
        "claude",
        json!({"model":"glm-5.2[1m]","contextSize":"200k"}),
    );
    assert!(has(&custom, &["--model", "glm-5.2[1m]"]));
    let narrowed = args("claude", json!({"model":"sonnet[1m]","contextSize":"200k"}));
    assert!(has(&narrowed, &["--model", "sonnet"]));
    let haiku = args("claude", json!({"model":"claude-haiku-4-5"}));
    assert!(has(&haiku, &["--permission-mode", "bypassPermissions"]));
}

#[test]
fn claude_applies_the_saved_agent_settings() {
    let defaults = launch("claude", json!({}));
    assert!(has(&defaults.options, &["--chrome"]));
    assert_eq!(defaults.env["CLAUDE_CODE_NO_FLICKER"], "1");
    assert_eq!(defaults.env["CLAUDE_CODE_SCROLL_SPEED"], "5");
    assert_eq!(
        defaults.env.contains_key("CLAUDE_CODE_USE_POWERSHELL_TOOL"),
        cfg!(windows)
    );

    let chosen = launch_with(
        "claude",
        json!({}),
        json!({"chromeIntegration":false,"noFlicker":false,"scrollSpeed":"8","usePowershellTool":false}),
        false,
    );
    assert!(has(&chosen.options, &["--no-chrome"]));
    assert!(!chosen.options.iter().any(|arg| arg == "--chrome"));
    assert_eq!(chosen.env["CLAUDE_CODE_SCROLL_SPEED"], "8");
    assert!(!chosen.env.contains_key("CLAUDE_CODE_NO_FLICKER"));
    assert!(!chosen.env.contains_key("CLAUDE_CODE_USE_POWERSHELL_TOOL"));

    // Native Chrome is not reachable from inside a distribution.
    let terminal = terminal_provider("claude").expect("claude");
    let inside = (terminal.argv)(&TerminalLaunchRequest {
        config: &json!({}),
        agent_settings: &json!({"chromeIntegration":true}),
        model_pinned: false,
        hooked: false,
        session: TerminalSession::Fresh,
        scope: &SessionScope {
            cwd: String::new(),
            command: String::new(),
            env: Default::default(),
            wsl: true,
            distro: None,
        },
        cli_version: &|| None,
        browser_tools: false,
        user_servers: &[],
    });
    assert!(has(&inside.options, &["--no-chrome"]));
}

#[test]
fn a_codex_terminal_starts_without_the_apps_desktop_control_plugins() {
    let dir = tempfile::tempdir().expect("directory");
    let home = dir.path().join("codex");
    let distro_home = dir.path().join("home/user/.codex");
    let config = "[plugins.\"computer-use@openai-bundled\"]\nenabled = true\n\
        [plugins.\"github@openai-curated\"]\nenabled = true\n\
        [mcp_servers.node_repl]\ncommand = \"cua_node\"\n";
    for home in [&home, &distro_home] {
        std::fs::create_dir_all(home).expect("home");
        std::fs::write(home.join("config.toml"), config).expect("config");
    }
    let start = |scope: &SessionScope| {
        let codex = terminal_provider("codex").expect("codex");
        (codex.argv)(&TerminalLaunchRequest {
            config: &json!({}),
            agent_settings: &Value::Null,
            cli_version: &|| None,
            browser_tools: false,
            user_servers: &[],
            model_pinned: false,
            hooked: false,
            session: TerminalSession::Fresh,
            scope,
        })
        .options
    };
    let native = SessionScope {
        cwd: dir.path().to_string_lossy().into_owned(),
        command: String::new(),
        env: BTreeMap::from([("CODEX_HOME".into(), home.to_string_lossy().into_owned())]),
        wsl: false,
        distro: None,
    };
    let inside = SessionScope {
        cwd: "/work".into(),
        command: String::new(),
        env: Default::default(),
        wsl: true,
        distro: Some(Distro {
            name: "Ubuntu".into(),
            root: dir.path().to_path_buf(),
            home: "/home/user".into(),
        }),
    };
    for scope in [&native, &inside] {
        let args = start(scope);
        assert!(has(
            &args,
            &[
                "-c",
                "plugins.\"computer-use@openai-bundled\".enabled=false"
            ]
        ));
        assert!(has(&args, &["-c", "mcp_servers.node_repl.enabled=false"]));
        assert!(!args.iter().any(|arg| arg.contains("github")));
    }
}

#[test]
fn a_pinned_local_model_takes_no_thread_model_or_effort() {
    let config = json!({"model":"model-x","effort":"high","fast":true,"sandboxMode":"read-only"});
    let claude = launch_with("claude", config.clone(), Value::Null, true).options;
    let codex = launch_with("codex", config, Value::Null, true).options;
    for args in [&claude, &codex] {
        assert!(!args.iter().any(|arg| arg.contains("model-x")
            || arg.contains("effort")
            || arg.contains("fast")
            || arg.contains("context_window")));
    }
    assert!(has(&codex, &["-s", "read-only"]));
}

#[test]
fn codex_forwards_sandbox_approval_and_context_window() {
    assert_eq!(
        args(
            "codex",
            json!({"model":"gpt-x","fast":true,"contextSize":"272k",
                "approvalPolicy":"never","approvalsReviewer":"auto_review",
                "sandboxMode":"read-only"}),
        ),
        [
            "--enable",
            "goals",
            "-m",
            "gpt-x",
            "-c",
            "service_tier=\"fast\"",
            "-c",
            "model_context_window=272000",
            "-c",
            "model_auto_compact_token_limit=258400",
            "-a",
            "never",
            "-c",
            "approvals_reviewer=\"user\"",
            "-s",
            "read-only",
            "-c",
            "tui.notifications=true",
            "-c",
            "tui.notification_condition=\"always\"",
            "-c",
            "tui.notification_method=\"osc9\"",
        ]
    );
}

#[test]
fn muse_contributor_mode_needs_consent_and_a_verified_model() {
    let config = json!({"model":"muse-spark-1.3-contributor"});
    let off = launch_with(
        "muse",
        config.clone(),
        json!({"allowModelTraining":"true"}),
        false,
    );
    assert_eq!(off.env["MUSE_CONTRIBUTOR_MODE"], "0");
    assert!(has(&off.options, &["--model", "muse-spark-1.3"]));
    let on = launch_with("muse", config, json!({"allowModelTraining":true}), false);
    assert_eq!(on.env["MUSE_CONTRIBUTOR_MODE"], "1");
    assert!(has(&on.options, &["--model", "muse-spark-1.3-contributor"]));
    let unknown = launch_with(
        "muse",
        json!({"model":"muse-next-1.0"}),
        json!({"allowModelTraining":true}),
        false,
    );
    assert_eq!(unknown.env["MUSE_CONTRIBUTOR_MODE"], "0");
}

#[test]
fn provider_specific_model_spellings_and_defaults() {
    let saved = args(
        "antigravity",
        json!({"model":"Claude Sonnet 4.6 (Thinking)"}),
    );
    assert!(has(&saved, &["--model", "claude-sonnet-4-6"]));
    assert!(!saved.contains(&"--effort".into()));
    let split = args("antigravity", json!({"model":"Gemini 3.1 Pro (High)"}));
    assert!(has(
        &split,
        &["--model", "gemini-3.1-pro", "--effort", "high"]
    ));
    assert!(!args("antigravity", json!({"model":"auto"})).contains(&"--model".into()));
    assert!(has(&args("qoder", json!({})), &["--model", "auto"]));
    assert!(has(&args("qwen", json!({})), &["--model", "Qwen3.8-Flash"]));
    let qwen = args(
        "qwen",
        json!({"model":"qwen3.8-max","approvalPolicy":"auto-edit","effort":"none"}),
    );
    assert!(has(
        &qwen,
        &[
            "--model",
            "Qwen3.8-Max",
            "--permission-mode",
            "accept_edits",
            "--thinking",
            "disabled"
        ]
    ));
    assert!(!args("copilot", json!({"model":"GPT ─ overlay"})).contains(&"--model".into()));
    assert!(
        !args("devin", json!({"model":"devin-cloud-native-default"})).contains(&"--model".into())
    );
    assert!(!args("pi", json!({"effort":"ultra"})).contains(&"--thinking".into()));
    assert!(args("opencode", json!({"model":"a/b"})).is_empty());
}

#[test]
fn composer_readiness_excludes_trust_dialog() {
    let ready = terminal_provider("claude")
        .expect("claude")
        .composer
        .ready
        .expect("claude waits for its composer");
    assert!(!ready("Do you trust the files in this folder?"));
    assert!(ready("❯ ─── ? for shortcuts"));
    assert!(ready("low · /effort ─── ❯ ─── ⏵⏵ auto mode on"));
    assert!(ready("❯ ─── (shift+tab\x1b[40Gto\x1b[44Gcycle)"));
    assert!(!ready("❯ No, exit\nYes, I trust this folder"));
}

#[test]
fn every_provider_resumes_the_saved_session() {
    let home = TempDir::new().expect("home");
    let scope = scope_at(home.path());
    let resume = TerminalSession::Resume("saved-id");
    for (provider, expected) in [
        ("antigravity", &["--conversation", "saved-id"][..]),
        ("claude", &["--resume", "saved-id"]),
        ("codex", &["resume"]),
        ("copilot", &["--session-id=saved-id"]),
        ("gemini", &["--resume", "saved-id"]),
        ("grok", &["-r", "saved-id"]),
        ("kimi", &["--session", "saved-id"]),
        ("muse", &["resume", "saved-id"]),
        ("opencode", &["--session", "saved-id"]),
        ("pi", &["--session", "saved-id"]),
        ("qoder", &["--resume", "saved-id"]),
        ("qwen", &["--resume", "saved-id"]),
    ] {
        let options = launch_session(provider, resume, &scope).options;
        assert!(has(&options, expected), "{provider}: {options:?}");
    }
    let codex = launch_session("codex", resume, &scope);
    assert_eq!(codex.trailing, ["saved-id"]);
    for provider in ["devin", "fx"] {
        let trailing = launch_session(provider, resume, &scope).trailing;
        assert_eq!(trailing, ["--resume", "saved-id"], "{provider}");
    }
    let id = "0b9f3f0e-3c39-4a57-9d55-000000000001";
    let commandcode = launch_session("commandcode", TerminalSession::Resume(id), &scope);
    assert!(has(&commandcode.options, &["--resume", id]));
    let antigravity_fresh = launch_session("antigravity", TerminalSession::Fresh, &scope).options;
    assert!(
        !has(&antigravity_fresh, &["--new-project"]),
        "{antigravity_fresh:?}"
    );
    let antigravity = launch_session("antigravity", resume, &scope).options;
    assert!(!has(&antigravity, &["--new-project"]), "{antigravity:?}");
}

#[test]
fn grok_assigns_an_id_again_when_its_session_was_never_stored() {
    let home = TempDir::new().expect("home");
    let scope = scope_at(home.path());
    let id = "0b9f3f0e-3c39-4a57-9d55-000000000001";
    write(home.path().join(".grok/sessions/other/keep"), "");
    let options = launch_session("grok", TerminalSession::Resume(id), &scope).options;
    assert!(has(&options, &["-s", id]), "{options:?}");

    let stored = home.path().join(".grok/sessions/moved").join(id);
    write(stored.join("log"), "");
    let options = launch_session("grok", TerminalSession::Resume(id), &scope).options;
    assert!(has(&options, &["-r", id]), "{options:?}");
}

#[test]
fn grok_reads_the_store_of_a_reachable_distribution() {
    let root = TempDir::new().expect("distribution");
    let mut scope = scope_at(root.path());
    scope.wsl = true;
    scope.env.clear();
    let id = "0b9f3f0e-3c39-4a57-9d55-000000000002";
    let resumed = |scope: &SessionScope, flag: &str| {
        let options = launch_session("grok", TerminalSession::Resume(id), scope).options;
        assert!(has(&options, &[flag, id]), "{options:?}");
    };
    // Its files cannot be reached: nothing is assumed.
    resumed(&scope, "-r");
    scope.distro = Some(Distro {
        name: "test".to_owned(),
        root: root.path().to_path_buf(),
        home: "/home/me".to_owned(),
    });
    resumed(&scope, "-r");
    write(root.path().join("home/me/.grok/sessions/other/keep"), "");
    resumed(&scope, "-s");
    write(
        root.path()
            .join("home/me/.grok/sessions/moved")
            .join(id)
            .join("log"),
        "",
    );
    resumed(&scope, "-r");
}

#[test]
fn codex_claims_only_interactive_sessions_of_this_project() {
    let home = TempDir::new().expect("home");
    let scope = scope_at(home.path());
    for (name, originator, source, cwd) in [
        ("ours", "codex-tui", json!("cli"), project()),
        ("headless", "codex_exec", json!("exec"), project()),
        (
            "child",
            "codex-tui",
            json!({"subagent":"review"}),
            project(),
        ),
        ("elsewhere", "codex-tui", json!("cli"), "/other".to_owned()),
    ] {
        let meta = json!({"type":"session_meta","payload":{
            "id":name,"originator":originator,"source":source,"cwd":cwd}});
        let rollout = format!(".codex/sessions/2026/01/02/rollout-x-{name}.jsonl");
        write(home.path().join(rollout), format!("{meta}\n"));
    }
    assert_eq!(stored_ids("codex", &scope), ["ours"]);
}

#[test]
fn file_stores_claim_only_sessions_of_this_project() {
    let home = TempDir::new().expect("home");
    let scope = scope_at(home.path());
    let root = home.path();
    let ours = "0b9f3f0e-3c39-4a57-9d55-000000000001";
    let theirs = "0b9f3f0e-3c39-4a57-9d55-000000000002";

    write(
        root.join(".kimi-code/sessions/key/session_ours/state.json"),
        json!({"workDir": project()}).to_string(),
    );
    write(
        root.join(".kimi-code/sessions/key2/session_theirs/state.json"),
        json!({"workDir": "/other"}).to_string(),
    );
    assert_eq!(stored_ids("kimi", &scope), ["session_ours"]);

    for (id, cwd) in [(ours, project()), (theirs, "/other".to_owned())] {
        let record = json!({"payload_type":"runtime.session.metadata",
            "payload":{"record":{"workspace_root": cwd}}});
        let muse = format!(".local/share/muse/sessions/2026/01/02/{id}/session.jsonl");
        write(root.join(muse), record.to_string());
        write(
            root.join(format!(".pi/agent/sessions/slug/{id}.jsonl")),
            json!({"type":"session","id":id,"cwd":cwd}).to_string(),
        );
    }
    assert_eq!(stored_ids("muse", &scope), [ours]);
    assert_eq!(stored_ids("pi", &scope), [ours]);

    let slug = if cfg!(windows) {
        "c-work-my-app"
    } else {
        "work-my-app"
    };
    for name in [
        format!("{slug}/{ours}.jsonl"),
        format!("{slug}/{ours}.checkpoints.jsonl"),
        format!("{slug}/hooks-audit-{theirs}.jsonl"),
        format!("other/{theirs}.jsonl"),
    ] {
        write(root.join(".commandcode/projects").join(name), "{}");
    }
    assert_eq!(stored_ids("commandcode", &scope), [ours]);
}

#[test]
fn antigravity_reads_the_workspace_field_rather_than_quoted_uris() {
    let home = TempDir::new().expect("home");
    let scope = scope_at(home.path());
    let uri = format!(
        "file://{}{}",
        if cfg!(windows) { "/" } else { "" },
        project().replace('\\', "/")
    );
    let framed = |uri: &str| [&[0x0a, uri.len() as u8], uri.as_bytes(), &[0x12]].concat();
    let dir = home.path().join(".gemini/antigravity-cli/conversations");
    let quoted = [b"see file:///other \x01".as_slice(), &framed(&uri)].concat();
    write(dir.join("ours.db"), quoted);
    write(dir.join("theirs.pb"), framed("file:///other"));
    write(dir.join("ours.db-shm"), "");
    assert_eq!(stored_ids("antigravity", &scope), ["ours"]);
}

#[test]
fn devin_reads_the_ids_recorded_for_this_project() {
    let home = TempDir::new().expect("home");
    let mut scope = scope_at(home.path());
    let data = home.path().to_string_lossy().into_owned();
    scope.env.insert("XDG_DATA_HOME".to_owned(), data);
    assert!(stored_ids("devin", &scope).is_empty());
    std::fs::create_dir_all(home.path().join("devin/cli")).expect("directories");
    let db = rusqlite::Connection::open(home.path().join("devin/cli/sessions.db")).expect("db");
    db.execute_batch("CREATE TABLE sessions (id TEXT, working_directory TEXT)")
        .expect("schema");
    for (id, cwd) in [("brave-tiger", project()), ("other", "/other".to_owned())] {
        db.execute("INSERT INTO sessions VALUES (?1, ?2)", [id, &cwd])
            .expect("row");
    }
    assert_eq!(stored_ids("devin", &scope), ["brave-tiger"]);
}

#[test]
fn rejected_resumes_are_recognised_through_terminal_layout() {
    let claude = terminal_provider("claude").expect("claude");
    assert!(claude.rejected_resume("No conversation found\r\nwith session ID: x"));
    assert!(!claude.rejected_resume("Welcome back"));
    let codex = terminal_provider("codex").expect("codex");
    assert!(!codex.rejected_resume("not found"));
}

#[test]
fn only_plain_ids_reach_a_command_line() {
    for id in ["0b9f3f0e-3c39-4a57", "ses_9.a:b", "brave-tiger"] {
        assert!(is_session_id(id), "{id}");
    }
    for id in ["--yolo", "a b", "a&calc", "%PATH%", "a\"b"] {
        assert!(!is_session_id(id), "{id}");
    }
}

#[test]
fn file_configured_clis_get_the_servers_in_their_own_shape() {
    let builtin = McpServer::Http {
        name: "poracode".to_owned(),
        url: "http://127.0.0.1/mcp".to_owned(),
        headers: vec![HttpHeader {
            name: "Authorization".to_owned(),
            value: "Bearer fixture-token".to_owned(),
        }],
    };
    for (provider, flag, url_key) in [
        ("copilot", "--additional-mcp-config", "url"),
        ("qoder", "--mcp-config", "url"),
        ("qwen", "--mcp-config", "url"),
    ] {
        let connect = terminal_provider(provider)
            .expect("provider")
            .attach
            .expect("MCP");
        let mut files = Vec::new();
        let (args, env) = connect(TerminalAttach {
            builtins: std::slice::from_ref(&builtin),
            users: &mut Vec::new(),
            files: &mut files,
            command: provider,
            cwd: ".",
            env: &BTreeMap::new(),
            config: &Value::Null,
            hooks: None,
            wsl: None,
        })
        .expect("MCP launch");
        assert_eq!(args[0], flag, "{provider}");
        assert!(
            !args.join(" ").contains("fixture-token"),
            "{provider}: {args:?}"
        );
        let path = args[1].trim_start_matches('@');
        let config: Value =
            serde_json::from_slice(&std::fs::read(path).expect("config")).expect("JSON");
        let server = &config["mcpServers"]["poracode"];
        assert_eq!(server[url_key], "http://127.0.0.1/mcp", "{provider}");
        // Copilot's file only names the secret.
        let header = server["headers"]["Authorization"].as_str().expect("header");
        if provider == "copilot" {
            let variable = header.trim_start_matches("${").trim_end_matches('}');
            assert_eq!(env[variable], "Bearer fixture-token");
        } else {
            assert_eq!(header, "Bearer fixture-token", "{provider}");
        }
    }
}

#[test]
fn every_status_table_compiles_and_reads_its_screens() {
    let read = |provider: &str, screen: &str| {
        let rules = terminal_provider(provider).expect("provider").status.rules;
        // The PTY owner takes the highest priority match across lines.
        let rule = rules
            .iter()
            .filter(|rule| {
                let pattern = regex::Regex::new(rule.pattern).expect("pattern compiles");
                screen.lines().any(|line| pattern.is_match(line))
            })
            .max_by_key(|rule| rule.priority)?;
        Some((rule.status, rule.attention))
    };
    let working = Some(("working", "working"));
    let approval = Some(("needs_approval", "needs_approval"));
    for (provider, screen, expected) in [
        ("antigravity", "(esc to cancel, 3s)", working),
        ("commandcode", "esc to interrupt", working),
        ("copilot", "Permission request (shell)", approval),
        ("devin", "Approve?", approval),
        (
            "kimi",
            "Trust this folder?",
            Some(("needs_reply", "needs_approval")),
        ),
        ("kimi", "context: 12.5% (", Some(("idle", "none"))),
        ("muse", "◆ Working", working),
        ("opencode", "esc interrupt", working),
        ("pi", "esc to abort", working),
        // Tool output above the footer must not read as Pi's own error.
        (
            "pi",
            "test result: 4 passed; 0 failed\n(esc to abort)",
            working,
        ),
        ("pi", "Error: request failed", Some(("idle", "none"))),
    ] {
        assert_eq!(read(provider, screen), expected, "{provider}: {screen}");
    }
}

#[test]
fn terminal_notifications_are_read_per_provider() {
    let title = |text: &str| json!({"kind":"title", "code":0, "text":text});
    let notify = |body: &str| json!({"kind":"notification", "code":9, "title":"", "body":body});
    let shell = json!({"kind":"shell", "code":133, "event":{"kind":"command-pre-exec"}});
    let program = |state: &str, reason: Option<&str>| json!({"kind":"program-status", "code":7501, "state":state, "reason":reason});
    let read = |provider: &str, event: &Value| {
        let osc = terminal_provider(provider).expect("provider").status.osc;
        osc.and_then(|read| read(event)).map(|(status, _)| status)
    };
    for (provider, event, expected) in [
        (
            "claude",
            title("\u{2802} Refactor"),
            Some(ThreadStatus::Working),
        ),
        ("claude", title("\u{2733} Refactor"), None),
        ("claude", notify("4;0;"), Some(ThreadStatus::Idle)),
        ("fx", program("working", None), Some(ThreadStatus::Working)),
        (
            "fx",
            program("blocked", Some("permission")),
            Some(ThreadStatus::NeedsApproval),
        ),
        (
            "fx",
            program("blocked", None),
            Some(ThreadStatus::NeedsReply),
        ),
        ("fx", program("error", None), Some(ThreadStatus::Idle)),
        ("fx", program("clear", None), None),
        ("qwen", notify("4;3"), Some(ThreadStatus::Working)),
        ("codex", notify("All done."), Some(ThreadStatus::Idle)),
        ("codex", title("\u{2807} Task"), Some(ThreadStatus::Working)),
        ("codex", program("idle", None), Some(ThreadStatus::Idle)),
        (
            "codex",
            notify("Plan mode prompt: implement?"),
            Some(ThreadStatus::NeedsApproval),
        ),
        ("copilot", shell, Some(ThreadStatus::Working)),
        ("gemini", title("✦  Working…"), Some(ThreadStatus::Working)),
        (
            "gemini",
            title("✋  Action Required"),
            Some(ThreadStatus::NeedsReply),
        ),
        ("gemini", title("◇  Ready"), Some(ThreadStatus::Idle)),
        (
            "opencode",
            notify("Permission needed"),
            Some(ThreadStatus::NeedsApproval),
        ),
        ("kimi", notify("4;3"), None),
    ] {
        assert_eq!(read(provider, &event), expected, "{provider}: {event}");
    }
}

#[test]
fn codex_launches_carry_the_configured_sub_agent_defaults() {
    let settings = json!({"subagentModel":"gpt-5.4-mini", "planModeReasoningEffort":"high"});
    let scope = SessionScope {
        cwd: ".".to_owned(),
        command: String::new(),
        env: BTreeMap::new(),
        wsl: false,
        distro: None,
    };
    let options = (terminal_provider("codex").expect("codex").argv)(&TerminalLaunchRequest {
        config: &json!({}),
        cli_version: &|| Some("0.167.0".to_owned()),
        browser_tools: false,
        user_servers: &[],
        agent_settings: &settings,
        model_pinned: false,
        hooked: false,
        session: TerminalSession::Fresh,
        scope: &scope,
    })
    .options;
    assert!(has(
        &options,
        &["-c", "agents.default_subagent_model=\"gpt-5.4-mini\""]
    ));
    assert!(has(
        &options,
        &["-c", "plan_mode_reasoning_effort=\"high\""]
    ));
}

#[test]
fn codex_terminals_enable_goals_on_a_cli_that_has_them() {
    let enabled = |version: Option<&'static str>, wsl| {
        let scope = SessionScope {
            cwd: ".".to_owned(),
            command: String::new(),
            env: BTreeMap::new(),
            wsl,
            distro: None,
        };
        let cli_version = move || version.map(str::to_owned);
        let options = (terminal_provider("codex").expect("codex").argv)(&TerminalLaunchRequest {
            config: &json!({}),
            cli_version: &cli_version,
            browser_tools: false,
            user_servers: &[],
            agent_settings: &Value::Null,
            model_pinned: false,
            hooked: false,
            session: TerminalSession::Fresh,
            scope: &scope,
        })
        .options;
        has(&options, &["--enable", "goals"])
    };
    assert!(enabled(Some("0.130.0"), false));
    assert!(enabled(None, false));
    assert!(!enabled(Some("0.129.4"), false));
    assert!(!enabled(None, true));
}

#[test]
fn claude_hooks_and_session_flags_share_one_settings_file() {
    let config = json!({"model":"opus", "fast":true});
    let request = |hooked| {
        let scope = SessionScope {
            cwd: ".".to_owned(),
            command: String::new(),
            env: BTreeMap::new(),
            wsl: false,
            distro: None,
        };
        let argv = terminal_provider("claude").expect("claude").argv;
        argv(&TerminalLaunchRequest {
            config: &config,
            cli_version: &|| None,
            browser_tools: false,
            user_servers: &[],
            agent_settings: &Value::Null,
            model_pinned: false,
            hooked,
            session: TerminalSession::Fresh,
            scope: &scope,
        })
        .options
    };
    assert!(has(
        &request(false),
        &["--settings", r#"{"fastMode":true}"#]
    ));
    assert!(!request(true).iter().any(|arg| arg == "--settings"));

    let hooks = HookCommand::new("/opt/poracode-hook", "/opt/hook-spec.json");
    let mut files = Vec::new();
    let connect = terminal_provider("claude").expect("claude").attach;
    let (args, _) = connect.expect("attach")(TerminalAttach {
        builtins: &[],
        users: &mut Vec::new(),
        files: &mut files,
        command: "claude",
        cwd: ".",
        env: &BTreeMap::new(),
        config: &config,
        hooks: Some(&hooks),
        wsl: None,
    })
    .expect("attach");
    assert_eq!(args[0], "--settings");
    let settings: Value =
        serde_json::from_slice(&std::fs::read(&args[1]).expect("settings")).expect("JSON");
    assert_eq!(settings["fastMode"], true);
    assert_eq!(settings["preferredNotifChannel"], "iterm2");
    assert_eq!(settings["hooks"]["PostToolUse"][0]["matcher"], "*");
}

#[test]
fn gemini_reads_hooks_and_servers_from_a_private_settings_file() {
    let hooks = HookCommand::new("/opt/poracode-hook", "/opt/hook-spec.json");
    let builtin = McpServer::Http {
        name: "poracode".to_owned(),
        url: "http://127.0.0.1/mcp".to_owned(),
        headers: Vec::new(),
    };
    let mut files = Vec::new();
    let connect = terminal_provider("gemini").expect("gemini").attach;
    let (args, env) = connect.expect("attach")(TerminalAttach {
        builtins: std::slice::from_ref(&builtin),
        users: &mut Vec::new(),
        files: &mut files,
        command: "gemini",
        cwd: ".",
        env: &BTreeMap::new(),
        config: &Value::Null,
        hooks: Some(&hooks),
        wsl: None,
    })
    .expect("attach");
    assert!(args.is_empty());
    let path = &env["GEMINI_CLI_SYSTEM_SETTINGS_PATH"];
    let settings: Value =
        serde_json::from_slice(&std::fs::read(path).expect("settings")).expect("JSON");
    assert!(settings["hooks"]["AfterAgent"][0]["hooks"][0]["command"].is_string());
    assert_eq!(
        settings["mcpServers"]["poracode"]["httpUrl"],
        "http://127.0.0.1/mcp"
    );
}

#[test]
fn a_launch_prompt_goes_on_the_command_line_where_the_cli_takes_one() {
    let arguments = |provider: &str, prompt: &str| {
        terminal_provider(provider)
            .expect("provider")
            .launch_prompt
            .arguments(prompt)
    };
    let text = "first line\n\nsecond \"line\"";
    for (provider, before) in [
        ("antigravity", &["--prompt-interactive"][..]),
        ("codex", &[]),
        ("commandcode", &[]),
        ("copilot", &["-i"]),
        ("devin", &["--"]),
        ("gemini", &["--prompt-interactive"]),
        ("pi", &[]),
        ("qoder", &["--prompt-interactive"]),
        ("qwen", &["--prompt-interactive"]),
    ] {
        let mut expected = before.to_vec();
        expected.push(text);
        assert_eq!(arguments(provider, text).expect(provider), expected);
    }
    for typed in ["claude", "fx", "grok", "kimi", "muse", "opencode"] {
        assert_eq!(arguments(typed, text), None, "{typed}");
    }
    assert_eq!(
        arguments("codex", "--yolo"),
        None,
        "a bare flag-like prompt"
    );
    assert!(arguments("gemini", "--yolo").is_some());
    assert_eq!(arguments("gemini", &"x".repeat(20_000)), None);
}

#[test]
fn typed_prompts_keep_their_lines_and_wait_for_the_composer() {
    let composer = |provider: &str| &terminal_provider(provider).expect("provider").composer;
    let ready = |provider: &str, screen: &str| composer(provider).ready.expect(provider)(screen);
    for (provider, screen) in [
        ("devin", "? for shortcuts"),
        ("fx", "full access \u{b7} model"),
        ("grok", "Shift+Tab:mode"),
        ("kimi", "? for shortcuts"),
        ("muse", "Voice input (\u{2325} + v to start)"),
        ("muse", "Type @ to search and insert workspace file paths"),
        ("opencode", "ctrl+p commands"),
    ] {
        assert!(ready(provider, screen), "{provider}");
        assert!(!ready(provider, "Loading..."), "{provider}");
    }
    let dialog = composer("kimi").dialog.expect("kimi dialogs");
    assert!(dialog("Trust this folder?"));

    assert_eq!(composer("grok").typed("a\nb\r\n"), "a\nb");
    assert_eq!(composer("opencode").typed("a"), "a");
    assert_eq!(composer("opencode").typed("a\nb"), "\x1b[200~a\nb\x1b[201~");
    assert_eq!(composer("devin").typed("a"), "\x1b[200~a\x1b[201~");
    assert_eq!(composer("claude").pause(0).as_millis(), 60);
    assert_eq!(composer("claude").pause(2).as_millis(), 950);
    assert_eq!(composer("kimi").pause(2).as_millis(), 200);

    let setup = composer("devin").setup.expect("devin setup");
    assert_eq!(setup(&json!({"mode":"plan"})), Some("/plan"));
    assert_eq!(setup(&json!({})), None);
}

#[test]
fn a_session_stored_inside_a_distribution_is_claimed_by_its_linux_project() {
    let root = tempfile::tempdir().expect("distribution root");
    let sessions = root.path().join("home/me/.codex/sessions/2026/01/02");
    std::fs::create_dir_all(&sessions).expect("sessions");
    let id = "019a0000-0000-7000-8000-000000000001";
    let meta = json!({"type":"session_meta", "payload":{"id":id, "originator":"codex-tui",
        "source":"cli", "cwd":"/home/me/app"}});
    std::fs::write(
        sessions.join(format!("rollout-2026-01-02T00-00-00-{id}.jsonl")),
        format!("{meta}\n"),
    )
    .expect("rollout");
    let scope = SessionScope {
        cwd: "/home/me/app".to_owned(),
        command: String::new(),
        env: Default::default(),
        wsl: true,
        distro: Some(Distro {
            name: "Ubuntu".to_owned(),
            root: root.path().to_owned(),
            home: "/home/me".to_owned(),
        }),
    };
    let SessionIds::Stored(store) = &terminal_provider("codex").expect("codex").session_ids else {
        panic!("codex stores its sessions");
    };
    let claimed: Vec<_> = (store.list)(&scope)
        .expect("listed")
        .iter()
        .filter_map(|session| (store.claim)(&scope, session))
        .collect();
    assert_eq!(claimed, [id]);
}

#[test]
fn a_distribution_launch_keeps_its_agent_from_opening_a_browser_there() {
    let added = |provider: &str| {
        let mut env = std::collections::BTreeMap::new();
        terminal_provider(provider)
            .expect("provider")
            .add_wsl_defaults(&mut env);
        env.into_iter().collect::<Vec<_>>()
    };
    let pair = |key: &str, value: &str| vec![(key.to_owned(), value.to_owned())];
    assert_eq!(added("fx"), pair("FX_NO_OPEN_BROWSER", "1"));
    for provider in [
        "antigravity",
        "claude",
        "codex",
        "commandcode",
        "copilot",
        "devin",
        "gemini",
        "grok",
        "kimi",
        "muse",
        "opencode",
        "qoder",
        "qwen",
    ] {
        assert_eq!(added(provider), pair("BROWSER", "/bin/true"), "{provider}");
    }
    assert!(added("pi").is_empty());
    let mut chosen = std::collections::BTreeMap::from([("BROWSER".to_owned(), "mine".to_owned())]);
    terminal_provider("claude")
        .expect("claude")
        .add_wsl_defaults(&mut chosen);
    assert_eq!(chosen["BROWSER"], "mine");
}

/// A stdio server as the relay leaves it: a Windows program with its
/// configuration in a private file.
fn relayed_server() -> UserMcpServer {
    UserMcpServer {
        id: "poracode".to_owned(),
        name: "poracode".to_owned(),
        timeout_ms: 5_000,
        approval_mode: None,
        disabled_tools: Vec::new(),
        transport: UserMcpTransport::Stdio {
            command: "/mnt/c/relay.exe".to_owned(),
            args: vec![
                "--launch-file".to_owned(),
                r"C:\private\mcp.json".to_owned(),
            ],
            env: BTreeMap::new(),
            cwd: None,
        },
    }
}

fn attach_in_missing_distro(provider: &str) -> (Vec<String>, BTreeMap<String, String>) {
    let wsl = WslTarget {
        distro: "PoracodeMissing".to_owned(),
        cwd: "/home/test".to_owned(),
    };
    let connect = terminal_provider(provider)
        .and_then(|terminal| terminal.attach)
        .expect("attach");
    connect(TerminalAttach {
        builtins: &[],
        users: &mut vec![relayed_server()],
        files: &mut Vec::new(),
        command: provider,
        cwd: ".",
        env: &BTreeMap::new(),
        config: &Value::Null,
        hooks: None,
        wsl: Some(&wsl),
    })
    .expect("the terminal still starts")
}

#[test]
fn codex_in_a_distribution_takes_relayed_servers_as_they_are() {
    let (args, env) = attach_in_missing_distro("codex");
    let joined = args.join(" ");
    assert!(
        joined.contains(r#".command="/mnt/c/relay.exe""#),
        "{joined}"
    );
    assert!(joined.contains(r#""--launch-file""#), "{joined}");
    // Not wrapped in a second relay on the host's side.
    assert!(!joined.contains("PORACODE_MCP"), "{joined}");
    assert!(env.is_empty(), "{env:?}");
}

#[test]
fn a_distribution_that_cannot_be_asked_does_not_stop_a_muse_terminal() {
    let (args, env) = attach_in_missing_distro("muse");
    assert!(args.is_empty() && env.is_empty(), "{args:?}");
}
