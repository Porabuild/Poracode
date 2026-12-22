use serde_json::{Value, json};

use super::{TerminalArgv, TerminalLaunchRequest, composer_ready, terminal_provider};

fn launch_with(provider: &str, config: Value, agent_settings: Value, pinned: bool) -> TerminalArgv {
    let terminal = terminal_provider(provider).expect("terminal provider");
    (terminal.argv)(&TerminalLaunchRequest {
        config: &config,
        agent_settings: &agent_settings,
        model_pinned: pinned,
        home_scope: false,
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
        ("qwen", &["--approval-mode", "plan"]),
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
        ("qwen", "default", &["--approval-mode", "default"]),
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
    assert!(has(&args("qwen", json!({})), &["--model", "qwen3.8-max"]));
    assert!(!args("copilot", json!({"model":"GPT ─ overlay"})).contains(&"--model".into()));
    assert!(
        !args("devin", json!({"model":"devin-cloud-native-default"})).contains(&"--model".into())
    );
    assert!(!args("pi", json!({"effort":"ultra"})).contains(&"--thinking".into()));
    assert!(args("opencode", json!({"model":"a/b"})).is_empty());
}

#[test]
fn composer_readiness_excludes_trust_dialog() {
    let ready = |output| composer_ready("claude", output);
    assert!(!ready("Do you trust the files in this folder?"));
    assert!(ready("❯ ─── ? for shortcuts"));
    assert!(ready("low · /effort ─── ❯ ─── ⏵⏵ auto mode on"));
    assert!(ready("❯ ─── (shift+tab\x1b[40Gto\x1b[44Gcycle)"));
    assert!(!ready("❯ No, exit\nYes, I trust this folder"));
}
