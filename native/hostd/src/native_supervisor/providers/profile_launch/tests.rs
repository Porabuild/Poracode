//! Profile launch settings, with home folders redirected into a fixture.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::{Value, json};

use super::*;

fn launch(
    driver: &str,
    id: &str,
    instances: &Value,
    env: &BTreeMap<String, String>,
    home: &Path,
) -> Result<ProfileSettings, String> {
    let home = home.to_string_lossy().into_owned();
    (profile_provider(driver).expect("profile support").launch)(&ProfileContext {
        data_root: Path::new(&home),
        id,
        config: &instances[id]["config"],
        env,
        distro: None,
        instances,
        resolve_home: &|path| Ok(path.replacen('~', &home, 1)),
    })
}

#[test]
fn grok_profiles_get_their_own_home_and_leader_socket() {
    let fixture = tempfile::tempdir().expect("fixture");
    let instances = json!({"work":{"driver":"cursor"}});
    let settings =
        launch("grok", "work", &instances, &BTreeMap::new(), fixture.path()).expect("grok profile");
    let home = &settings.env["GROK_HOME"];
    assert!(home.contains("grok-profiles") && home.ends_with("work"));
    assert!(settings.env["GROK_AUTH_PATH"].ends_with("auth.json"));
    for key in ["XAI_API_KEY", "CURSOR_API_KEY", "GROK_LEADER_SOCKET"] {
        assert_eq!(settings.env[key], "", "{key}");
    }
    assert_eq!(settings.env["GROK_CLAUDE_HOOKS_ENABLED"], "false");
    assert_eq!(settings.args[0], "--leader-socket");
    assert!(settings.args[1].contains("grok-sockets"));
}

#[test]
fn a_local_opencode_profile_pins_its_model_and_config() {
    let fixture = tempfile::tempdir().expect("fixture");
    let instances = json!({"local":{"driver":"opencode","displayName":"Mine","config":{
        "connection":"local","endpoint":"http://127.0.0.1:1/v1","model":"acme/model",
        "contextLength":32000}}});
    let env = BTreeMap::new();
    let settings =
        launch("opencode", "local", &instances, &env, fixture.path()).expect("opencode profile");
    assert_eq!(
        settings.model.as_deref(),
        Some("poracode-profile/acme/model")
    );
    let config: Value =
        serde_json::from_str(&settings.env["OPENCODE_CONFIG_CONTENT"]).expect("config");
    assert_eq!(
        config["providers"]["poracode-profile"]["models"]["acme/model"]["limit"]["context"],
        32000
    );
    assert!(settings.env["OPENCODE_CONFIG_DIR"].contains("opencode-profiles"));
    let database = &settings.env["OPENCODE_DB"];
    assert!(database.starts_with("opencode-profile-") && database.ends_with("-local.db"));

    let agent = json!({"local":{"driver":"opencode","config":{"connection":"agent"}}});
    let settings = launch("opencode", "local", &agent, &env, fixture.path()).expect("agent");
    assert!(settings.env.is_empty() && settings.model.is_none());
}

#[test]
fn devin_profiles_refuse_what_they_cannot_honor() {
    let fixture = tempfile::tempdir().expect("fixture");
    let refusal = |config: Value, env: &[(&str, &str)]| {
        let env = env
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect();
        let instances = json!({"work":{"driver":"devin","config":config}});
        launch("devin", "work", &instances, &env, fixture.path()).expect_err("refused")
    };
    for config in [
        json!({"format":3}),
        json!({"runtimeTarget":"cloud"}),
        json!({"orgId":"org"}),
        json!({"configPath":"relative/config.json"}),
        json!({"auth":{"kind":"owner-reference","ownerId":"gone"}}),
    ] {
        refusal(config, &[]);
    }
    assert!(refusal(json!({}), &[("WINDSURF_API_KEY", "key")]).contains("WINDSURF_API_KEY"));

    let path = fixture.path().join("config.json");
    let instances = json!({"work":{"driver":"devin",
        "config":{"configPath":path,"agentType":"review"}}});
    let settings = launch(
        "devin",
        "work",
        &instances,
        &BTreeMap::new(),
        fixture.path(),
    )
    .expect("devin profile");
    assert_eq!(settings.args, ["--config", &path.to_string_lossy()]);
    assert_eq!(settings.runtime_args, ["--agent-type", "review"]);
}
