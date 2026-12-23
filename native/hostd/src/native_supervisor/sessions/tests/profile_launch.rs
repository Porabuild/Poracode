//! Chat and terminal launches of a `kind:profile` selection.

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
