use serde_json::json;

use super::*;
use crate::native_supervisor::execd_client::{ExecdClient, ExecdClientConfig};

const KINDS: [&str; 17] = [
    "antigravity",
    "claude",
    "codex",
    "commandcode",
    "copilot",
    "deepseek",
    "devin",
    "factory",
    "fx",
    "gemini",
    "grok",
    "kimi",
    "muse",
    "opencode",
    "pi",
    "qoder",
    "qwen",
];

fn build(kind: &str, lane: OneShotLane) -> OneShotCommand {
    let OneShotRun::Command(build) = provider(kind).expect("provider").run else {
        return OneShotCommand::default();
    };
    build(&OneShotCall {
        model: if kind == "deepseek" {
            r#"["vendor","model"]"#
        } else {
            "model"
        },
        effort: None,
        fast: None,
        prompt: "prompt",
        lane,
        pinned: false,
        wsl: false,
        command: "cli",
        env: &std::collections::BTreeMap::new(),
    })
    .expect("command")
}

#[test]
fn utility_commands_never_bypass_permission_prompts() {
    for kind in KINDS {
        for lane in [OneShotLane::Project, OneShotLane::ReadOnlyWorkspace] {
            let args = build(kind, lane).args;
            for bypass in [
                "bypassPermissions",
                "bypass",
                "--dangerously-skip-permissions",
                "--dangerously-bypass-approvals-and-sandbox",
                "--always-approve",
                "--yolo",
            ] {
                assert!(!args.iter().any(|arg| arg == bypass), "{kind}: {args:?}");
            }
        }
    }
}

#[test]
fn saved_sessions_reopen_with_each_agents_own_arguments() {
    let reopen = |kind: &str| {
        let resume = provider(kind).expect("provider").resume?;
        Some(resume("s-1").join(" "))
    };
    for kind in ["claude", "gemini", "qoder", "qwen"] {
        assert_eq!(reopen(kind).as_deref(), Some("--resume s-1"), "{kind}");
    }
    assert_eq!(reopen("copilot").as_deref(), Some("--resume=s-1"));
    assert_eq!(reopen("antigravity").as_deref(), Some("--conversation s-1"));
    let asked = OneShotRequest {
        resume: Some("s-1".to_owned()),
        ..request("codex", OneShotSelection::default())
    };
    let error = refusal(&asked, "absent-agent");
    assert!(
        error.contains("cannot summarize a saved session"),
        "{error}"
    );
}

#[test]
fn claude_utility_lanes_restrict_tools_hooks_and_mcp() {
    let args = |lane| build("claude", lane).args.join(" ");
    let read_only = args(OneShotLane::ReadOnlyWorkspace);
    for flag in [
        "--safe-mode --restricted",
        "--tools Read,Glob,Grep --permission-mode plan",
        "--strict-mcp-config",
    ] {
        assert!(read_only.contains(flag), "{read_only}");
    }
    let text_only = args(OneShotLane::TextOnly);
    assert!(text_only.contains("--safe-mode --tools  --mcp-config"));
    assert!(text_only.contains("--strict-mcp-config"));
    assert_eq!(build("claude", OneShotLane::Project).stdin, "prompt");
}

fn request(kind: &str, selection: OneShotSelection) -> OneShotRequest {
    OneShotRequest {
        kind: kind.to_owned(),
        cwd: std::env::temp_dir().to_string_lossy().into_owned(),
        selection,
        resume: None,
        prompt: "a & echo injected".to_owned(),
        lane: OneShotLane::Project,
        profile: ProviderProfile::default(),
    }
}

fn refusal(request: &OneShotRequest, binary: &str) -> String {
    let dir = tempfile::tempdir().expect("execd dir");
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(dir.path().join("execd")))
        .expect("direct execd");
    run(
        &execd,
        request,
        binary,
        &Arc::new(AtomicBool::new(false)),
        Duration::from_secs(10),
    )
    .expect_err("refused before any answer")
}

#[test]
fn controls_an_agent_does_not_have_are_refused() {
    let selected = |value: serde_json::Value| OneShotSelection {
        effort: value["effort"].as_str().map(str::to_owned),
        fast: value["fast"].as_bool(),
        context_size: value["contextSize"].as_str().map(str::to_owned),
        ..OneShotSelection::default()
    };
    for control in [
        json!({"effort":"high"}),
        json!({"fast":true}),
        json!({"contextSize":"1m"}),
    ] {
        let error = refusal(&request("gemini", selected(control)), "absent-agent");
        assert!(error.contains("not supported"), "{error}");
    }
    assert!(
        refusal(
            &request("cursor", OneShotSelection::default()),
            "absent-agent"
        )
        .contains("does not support one-shot generation")
    );
    assert!(
        refusal(&request("pi", OneShotSelection::default()), "absent-agent")
            .contains("No default one-shot model")
    );
}

#[cfg(windows)]
#[test]
fn a_prompt_is_never_handed_to_a_shell() {
    let dir = tempfile::tempdir().expect("dir");
    let script = dir.path().join("agent.cmd");
    std::fs::write(&script, "@echo off\r\necho ran\r\n").expect("script");
    let error = refusal(
        &request("gemini", OneShotSelection::default()),
        &script.to_string_lossy(),
    );
    assert!(error.contains("cannot safely receive a prompt"), "{error}");
}

#[test]
fn agents_without_a_protocol_model_list_run_their_own_print_command() {
    let call = |kind: &str, model: &'static str| {
        let provider = provider(kind).expect("provider");
        assert!(provider.implicit_model);
        let OneShotRun::Command(build) = provider.run else {
            panic!("{kind} runs a command");
        };
        build(&OneShotCall {
            model,
            effort: None,
            fast: None,
            prompt: "prompt",
            lane: OneShotLane::Project,
            pinned: false,
            wsl: false,
            command: "cli",
            env: &std::collections::BTreeMap::new(),
        })
        .expect("command")
        .args
    };
    assert_eq!(
        call("antigravity", "gemini-3.5-flash"),
        ["--model", "gemini-3.5-flash", "-p", "prompt"]
    );
    assert!(provider("antigravity").expect("provider").detached);
    assert_eq!(
        call("commandcode", "default"),
        [
            "--trust",
            "--skip-onboarding",
            "--no-session",
            "-p",
            "prompt"
        ]
    );
    // fx's composer default is no model at all: it keeps its own.
    assert_eq!(call("fx", ""), ["ask", "--no-save"]);
}

/// Titles the host generates run on the same model as the composer's defaults.
/// An agent left out here has no default and takes its own.
#[test]
fn title_models_match_the_renderer_registrations() {
    const DECLARED: [(&str, &str, &str, &str); 11] = [
        ("claude", "claude", "haiku", "low"),
        ("codex", "codex", "gpt-5.6-luna", "low"),
        (
            "deepseek",
            "deepseek",
            "DEEPSEEK_ACCOUNT_FLASH_MODEL_ID",
            "low",
        ),
        ("devin", "devin", "swe-1-6-fast", ""),
        ("factory", "factory", "auto", ""),
        ("gemini", "gemini", "gemini-3.1-flash-lite", ""),
        ("grok", "grok", "grok-4.5", ""),
        ("kimi", "kimi", "kimi-code/kimi-for-coding", ""),
        ("muse", "muse", "muse-spark-1.3", "high"),
        ("opencode", "opencode", "opencode/big-pickle", ""),
        ("qoder", "qoder", "auto", ""),
    ];
    let renderer = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../src/renderer/components/providers");
    let qwen = ("qwen", "qwen", "qwen3.8-flash", "");
    for (kind, folder, model, effort) in DECLARED.into_iter().chain([qwen]) {
        let registered = std::fs::read_to_string(renderer.join(folder).join("index.tsx"))
            .expect("renderer plugin");
        assert!(registered.contains(model), "{kind} registers {model}");
        let title = title_model(kind).unwrap_or_else(|| panic!("{kind} has a title model"));
        // DeepSeek's id is a shared constant in the renderer.
        if model != "DEEPSEEK_ACCOUNT_FLASH_MODEL_ID" {
            assert_eq!(title.model, model, "{kind}");
        }
        assert_eq!(title.effort, effort, "{kind}");
    }
    for kind in ["antigravity", "commandcode", "copilot", "fx", "pi"] {
        assert!(title_model(kind).is_none(), "{kind}");
    }
}
