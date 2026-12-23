//! Chat and terminal launches of a `kind:profile` selection.

use super::terminal_launch::{FakeCli, fake_provider, start_payload};
use super::*;

fn settings_file(h: &Harness, instances: Value) {
    std::fs::write(
        h._dir.path().join("settings.json"),
        json!({ "agentInstances": instances }).to_string(),
    )
    .expect("settings");
}

#[test]
fn a_gemini_profile_reaches_its_own_account_or_nothing() {
    let h = Harness::new(vec![fake_manifest("gemini")]);
    let home = h._dir.path().join("gemini account");
    settings_file(
        &h,
        json!({"work":{"driver":"gemini","config":{"homeDir":home}}}),
    );
    let mut payload = gui_start_payload("profile", "gemini:work", "hello");
    payload["env"] = json!({"GEMINI_API_KEY":"inherited","GEMINI_CLI_HOME":"elsewhere"});
    h.service
        .dispatch("startThread", &payload)
        .expect("start profile");
    let env = h.backend.opened_configs()[0].env.clone();
    assert_eq!(env["GEMINI_CLI_HOME"], home.to_string_lossy());
    assert_eq!(env["GEMINI_API_KEY"], "");
    assert_eq!(env["GEMINI_FORCE_FILE_STORAGE"], "true");

    let error = h
        .service
        .dispatch(
            "startThread",
            &gui_start_payload("gone", "gemini:gone", "hello"),
        )
        .expect_err("unknown profile");
    assert!(error.contains("unavailable"), "{error}");
    assert_eq!(h.backend.opened_configs().len(), 1);
}

#[test]
fn a_terminal_thread_runs_the_profiles_command_and_environment() {
    let profile_cli = FakeCli::new(
        "echo %PROFILE_MARK% >> \"%~f0.args\"",
        "echo \"$PROFILE_MARK\" >> \"$0.args\"",
    );
    let (h, default_cli) = fake_provider("qwen");
    settings_file(
        &h,
        json!({"work":{"driver":"qwen",
            "config":{"binary":profile_cli.path,"args":["--from-profile"]},
            "environment":{"PROFILE_MARK":{"value":"marked"}}}}),
    );
    let mut payload = start_payload("t", "qwen:work", json!({}));
    payload["presentationMode"] = json!("terminal");
    h.run_terminal(&payload);
    let recorded = profile_cli.args();
    assert!(recorded.contains("--from-profile"), "{recorded}");
    assert!(recorded.contains("marked"), "{recorded}");
    let mut default_record = default_cli.path.clone().into_os_string();
    default_record.push(".args");
    assert!(!std::path::Path::new(&default_record).exists());
}
