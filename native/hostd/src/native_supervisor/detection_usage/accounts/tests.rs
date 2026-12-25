//! No test here reaches a sign-in or sign-out command: they stop at the
//! resolved command or at a refusal.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;

fn service(instances: Value) -> (tempfile::TempDir, DetectionUsageService) {
    let dir = tempfile::tempdir().unwrap();
    let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
    let events = Arc::new(EventBus::new());
    crate::settings_authority::write_compat_settings_patch(
        None,
        Some(&db),
        &events,
        &json!({ "agentInstances": instances }),
        None,
        false,
        false,
    )
    .unwrap();
    let service = DetectionUsageService::new(dir.path().to_path_buf(), db, events)
        .with_search_path_override(Vec::new());
    (dir, service)
}

#[test]
fn profiles_act_on_their_own_account_store() {
    let (dir, service) = service(json!({
        "work": { "id": "work", "driver": "claude",
            "config": { "configDir": "~/profiles/claude-work" } },
        "alt": { "id": "alt", "driver": "codex", "config": { "homeDir": "~/profiles/codex-alt" },
            "environment": { "OPENAI_API_KEY": { "value": "inherited" } } },
    }));
    let cli = service
        .agent_cli("claude:work", &AgentTarget::Native)
        .unwrap();
    assert!(cli.env["CLAUDE_CONFIG_DIR"].ends_with("claude-work"));
    let cli = service
        .agent_cli("codex:alt", &AgentTarget::Native)
        .unwrap();
    assert!(cli.env["CODEX_HOME"].ends_with("codex-alt"));
    assert_eq!(cli.env["OPENAI_API_KEY"], "");
    assert!(
        service
            .agent_cli("claude:missing", &AgentTarget::Native)
            .is_err()
    );
    drop(dir);
}

#[test]
fn a_devin_profile_reaches_the_clis_own_sign_in_commands() {
    // The host's own login, so resolving it creates no account folder.
    let (_dir, service) = service(json!({
        "work": { "id": "work", "driver": "devin",
            "config": { "auth": { "kind": "native-default" } } },
    }));
    let cli = service
        .agent_cli("devin:work", &AgentTarget::Native)
        .unwrap();
    assert!(matches!(cli.logout, Logout::Command(["auth", "logout"])));
    assert!(
        service
            .agent_cli("devin:missing", &AgentTarget::Native)
            .is_err()
    );
}

#[test]
fn sign_out_never_falls_back_to_the_base_account() {
    let (_dir, service) = service(json!({}));
    for kind in ["grok:work", "kimi:work"] {
        let error = service
            .logout_acp_agent(&json!({ "agentKind": kind }))
            .unwrap_err();
        assert!(error.contains("profiles sign in with the key"), "{error}");
    }
    let error = service
        .logout_acp_agent(&json!({ "agentKind": "antigravity" }))
        .unwrap_err();
    assert!(error.contains("not supported"), "{error}");
    let error = service
        .authenticate_acp_agent(&json!({ "agentKind": "nope", "methodId": "login" }))
        .unwrap_err();
    assert_eq!(error, "Unknown agent: nope");
}

#[test]
fn a_cancelled_or_finished_login_id_cannot_start() {
    let (_dir, service) = service(json!({}));
    let control = |action: &str, id: &str, extra: Value| {
        let mut params = json!({ "version": 1, "action": action, "operationId": id });
        if action == "start" {
            params["agentKind"] = json!("nope");
            params["methodId"] = json!("login");
        }
        for (key, value) in extra.as_object().into_iter().flatten() {
            params[key] = value.clone();
        }
        service.control_acp_authentication(&params)
    };
    let used = "Authentication operation ID was already used; start a new login.";
    control("cancel", "early", json!({})).unwrap();
    assert_eq!(control("start", "early", json!({})).unwrap_err(), used);
    assert_eq!(
        control("start", "once", json!({})).unwrap_err(),
        "Unknown agent: nope"
    );
    assert_eq!(control("start", "once", json!({})).unwrap_err(), used);
    let error = control(
        "start",
        "wsl",
        json!({ "envKind": "wsl", "wslDistro": "Ubuntu" }),
    )
    .unwrap_err();
    assert!(error.contains("unavailable in WSL"), "{error}");
}

#[test]
fn sign_in_records_are_kept_per_environment() {
    let (_dir, service) = service(json!({
        "acme": { "id": "acme", "driver": "acp-generic", "displayName": "Acme",
            "config": { "binary": "acme-acp" } },
    }));
    let saved = || {
        crate::settings_authority::read_compat_shared_object(None, Some(&service.db))
            .unwrap()
            .0["agentInstances"]["acme"]
            .clone()
    };
    let wsl = AgentTarget::Wsl("Ubuntu".to_owned());
    service
        .record_sign_in("acme", &AgentTarget::Native, true)
        .unwrap();
    service.record_sign_in("acme", &wsl, true).unwrap();
    assert_eq!(
        saved()["authAcknowledged"],
        json!({ "native": true, "wsl": { "Ubuntu": true } })
    );
    service
        .record_sign_in("acme", &AgentTarget::Native, false)
        .unwrap();
    service.record_sign_in("acme", &wsl, false).unwrap();
    assert!(saved().get("authAcknowledged").is_none());
    assert_eq!(saved()["displayName"], "Acme");
}

#[test]
fn a_registry_agent_signs_in_with_the_command_its_distribution_runs() {
    let (_dir, service) = service(json!({
        "acme": { "id": "acme", "driver": "acp-generic", "displayName": "Acme",
            "config": { "environmentCommands": {
                "native": { "binary": "acme.exe" },
                "wsl": { "Ubuntu": { "binary": "/opt/acme", "args": ["acp"] } } } } },
    }));
    let wsl = AgentTarget::Wsl("Ubuntu".to_owned());
    let cli = service.agent_cli("acp-generic:acme", &wsl).unwrap();
    assert_eq!(cli.binary, "/opt/acme");
    assert_eq!(cli.acp_args, Some(vec!["acp".to_owned()]));
    let native = service
        .agent_cli("acp-generic:acme", &AgentTarget::Native)
        .unwrap();
    assert_eq!(native.binary, "acme.exe");
}
