#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;

/// A packaged layout, a data root and a home, all in one scratch folder.
fn plugins(dir: &Path) -> HookPlugins {
    let helpers = dir.join("resources/wsl-helpers");
    let binary = helpers
        .join("hook")
        .join(super::super::mcp::mcp_relay_target_triple())
        .join(binary_name());
    let mut files = vec![(binary, "forwarder".to_owned())];
    for kind in ["claude", "commandcode", "copilot", "grok"] {
        let plugin = dir.join("resources/agent-plugins").join(kind);
        files.push((plugin.join("hook-spec.json"), "{}".to_owned()));
        files.push((
            plugin.join("plugin.json"),
            r#"{"version":"9.0.0"}"#.to_owned(),
        ));
    }
    for (path, text) in files {
        std::fs::create_dir_all(path.parent().expect("parent")).expect("layout");
        std::fs::write(path, text).expect("packaged file");
    }
    HookPlugins {
        data_dir: dir.join("data"),
        helpers: Some(helpers),
        home: Some(dir.join("home")),
        variable: |_| None,
    }
}

fn native() -> Value {
    json!({ "kind": "native" })
}

fn json_file(path: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).expect("read")).expect("json")
}

#[test]
fn installing_keeps_the_rest_of_a_user_file_and_uninstalling_restores_it() {
    let dir = tempfile::tempdir().expect("tempdir");
    let plugins = plugins(dir.path());
    let settings = dir.path().join("home/.commandcode/settings.json");
    std::fs::create_dir_all(settings.parent().expect("parent")).expect("dir");
    // Odd spacing, key order and a large number that a re-encoding would change.
    let original = r#"{
  "zeta": { "keep":  [1,2] },
  "alpha": 12345678901234567890123,
  "hooks": {
    "Stop": [
      {"hooks":[{"type":"command","command":"say done"}]}
    ],
    "Custom": [{ "hooks": [] }]
  }
}
"#;
    std::fs::write(&settings, original).expect("seed");
    let before = plugins.status("commandcode", &native(), None);
    assert_eq!(before["supported"], true);
    assert_eq!(before["installed"], false);

    plugins.install("commandcode", &native()).expect("install");
    let text = std::fs::read_to_string(&settings).expect("read");
    for kept in [
        r#""zeta": { "keep":  [1,2] }"#,
        r#""alpha": 12345678901234567890123"#,
        r#"{"hooks":[{"type":"command","command":"say done"}]}"#,
        r#""Custom": [{ "hooks": [] }]"#,
    ] {
        assert!(text.contains(kept), "{text}");
    }
    assert!(text.find("zeta") < text.find("alpha"), "{text}");
    let written: serde_json::Map<String, Value> = json_file(&settings)["hooks"]
        .as_object()
        .expect("hooks")
        .clone();
    for event in ["PreToolUse", "PostToolUse", "Stop"] {
        let entries = written[event].as_array().expect("entries");
        let command = entries.last().expect("ours")["hooks"][0]["command"]
            .as_str()
            .expect("command");
        assert!(
            command.contains("agent-plugins") && command.ends_with(event),
            "{command}"
        );
    }
    let staged = dir.path().join("data/agent-plugins/commandcode");
    assert_eq!(
        std::fs::read_to_string(staged.join(binary_name())).expect("staged"),
        "forwarder"
    );
    let status = plugins.status("commandcode", &native(), None);
    assert_eq!(status["installed"], true, "{status}");
    assert_eq!(status["version"], "9.0.0");
    assert!(plugins.installed_for_launch("commandcode"));

    // Installing again changes nothing.
    plugins.install("commandcode", &native()).expect("again");
    assert_eq!(std::fs::read_to_string(&settings).expect("read"), text);

    plugins
        .uninstall("commandcode", &native())
        .expect("uninstall");
    let text = std::fs::read_to_string(&settings).expect("read");
    assert_eq!(
        json_file(&settings)["hooks"],
        serde_json::from_str::<Value>(original).expect("original")["hooks"],
        "{text}"
    );
    assert!(
        text.contains(r#""alpha": 12345678901234567890123"#),
        "{text}"
    );
    assert!(!staged.exists());
    assert!(!plugins.installed_for_launch("commandcode"));
}

#[test]
fn a_file_this_host_owns_is_deleted_unless_the_user_added_to_it() {
    let dir = tempfile::tempdir().expect("tempdir");
    let plugins = plugins(dir.path());
    let file = dir.path().join("home/.grok/hooks/poracode-status.json");
    let legacy = file.with_file_name("lightcode-status.json");
    std::fs::create_dir_all(file.parent().expect("parent")).expect("dir");
    std::fs::write(
        &legacy,
        r#"{"hooks":{"Stop":[{"hooks":[{"command":"/old/agent-plugins/grok/lightcode-hook Stop"}]}]}}"#,
    )
    .expect("legacy");

    plugins.install("grok", &native()).expect("install");
    assert!(!legacy.exists(), "legacy file kept");
    let written = json_file(&file);
    let mut events: Vec<&String> = written["hooks"]
        .as_object()
        .expect("hooks")
        .keys()
        .collect();
    events.sort();
    assert_eq!(
        events,
        ["Notification", "SessionStart", "Stop", "UserPromptSubmit"]
    );
    assert_eq!(written["hooks"]["Stop"][0]["hooks"][0]["timeout"], 5);
    plugins.uninstall("grok", &native()).expect("uninstall");
    assert!(!file.exists(), "owned file kept");

    plugins.install("copilot", &native()).expect("copilot");
    let file = dir.path().join("home/.copilot/hooks/poracode-status.json");
    let mut written = json_file(&file);
    assert_eq!(written["version"], 1);
    assert!(written["hooks"]["sessionStart"][0]["bash"].is_string());
    assert_eq!(
        written["hooks"]["sessionStart"][0]["powershell"].is_string(),
        cfg!(windows)
    );
    written["hooks"]["sessionStart"]
        .as_array_mut()
        .expect("entries")
        .push(json!({ "type": "command", "bash": "mine" }));
    std::fs::write(&file, written.to_string()).expect("edit");
    plugins.uninstall("copilot", &native()).expect("uninstall");
    assert_eq!(
        json_file(&file),
        json!({ "version": 1, "hooks": { "sessionStart": [{ "type": "command", "bash": "mine" }] } })
    );
}

#[test]
fn an_unreadable_file_is_left_as_it_is() {
    let dir = tempfile::tempdir().expect("tempdir");
    let plugins = plugins(dir.path());
    let settings = dir.path().join("home/.commandcode/settings.json");
    std::fs::create_dir_all(settings.parent().expect("parent")).expect("dir");
    for broken in [
        "{ // a comment\n}",
        r#"{"hooks": []}"#,
        r#"{"hooks": {"Stop": {}}}"#,
    ] {
        std::fs::write(&settings, broken).expect("seed");
        let error = plugins
            .install("commandcode", &native())
            .expect_err("refused");
        assert!(error.contains("was not changed"), "{error}");
        assert_eq!(std::fs::read_to_string(&settings).expect("read"), broken);
    }
    assert_eq!(
        plugins.status("commandcode", &native(), None)["installed"],
        false
    );
}

#[test]
fn per_launch_hooks_need_no_install_and_other_places_are_unsupported() {
    let dir = tempfile::tempdir().expect("tempdir");
    let plugins = plugins(dir.path());
    let status = plugins.status("claude", &native(), None);
    assert_eq!(
        status,
        json!({ "agentKind": "claude", "env": { "kind": "native" }, "supported": true,
                "installed": true, "bundledVersion": "9.0.0", "version": "9.0.0",
                "canUninstall": false })
    );
    plugins.install("claude", &native()).expect("already there");
    assert!(plugins.uninstall("claude", &native()).is_err());
    assert!(!dir.path().join("home").exists());

    let wsl = json!({ "kind": "wsl", "distro": "Ubuntu" });
    assert_eq!(
        plugins.status("grok", &wsl, None)["reason"],
        "unsupported environment"
    );
    assert!(plugins.install("grok", &wsl).is_err());
    let other = plugins.status("codex", &native(), Some("1.0.0"));
    assert_eq!(other["reason"], "unsupported provider");
    assert_eq!(other["bundledVersion"], "1.0.0");
    assert!(plugins.install("codex", &native()).is_err());
}

/// The Node host named the same staged folder, so its entries are replaced
/// rather than run a second time beside the new ones.
#[test]
fn entries_an_earlier_host_wrote_are_replaced() {
    let dir = tempfile::tempdir().expect("tempdir");
    let plugins = plugins(dir.path());
    let settings = dir.path().join("home/.commandcode/settings.json");
    std::fs::create_dir_all(settings.parent().expect("parent")).expect("dir");
    let wrapper = dir
        .path()
        .join("data/agent-plugins/commandcode/poracode-hook.cmd");
    let events = ["PreToolUse", "PostToolUse", "Stop"];
    let hooks: serde_json::Map<String, Value> = events
        .iter()
        .map(|event| {
            let command = format!("cmd.exe /d /s /c call \"{}\" {event}", wrapper.display());
            let entry = json!([{ "hooks": [{ "type": "command", "command": command }] }]);
            ((*event).to_owned(), entry)
        })
        .collect();
    std::fs::write(&settings, json!({ "hooks": hooks }).to_string()).expect("seed");
    // Without the staged forwarder those entries do not count as installed.
    assert_eq!(
        plugins.status("commandcode", &native(), None)["installed"],
        false
    );

    plugins.install("commandcode", &native()).expect("install");
    let written = json_file(&settings);
    for event in events {
        let entries = written["hooks"][event].as_array().expect("entries");
        assert_eq!(entries.len(), 1, "{written}");
        let command = entries[0]["hooks"][0]["command"].as_str().expect("command");
        assert!(command.contains(binary_name()), "{command}");
        assert!(!command.contains("poracode-hook.cmd"), "{command}");
    }
}
