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

/// A forwarder under `root`; only `live` ones are created.
fn forwarder(root: &Path, kind: &str, name: &str, live: bool) -> String {
    let path = root.join("agent-plugins").join(kind).join(name);
    if live {
        std::fs::create_dir_all(path.parent().expect("parent")).expect("dir");
        std::fs::write(&path, "").expect("script");
    }
    path.to_str().expect("UTF-8").to_owned()
}

fn seed(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().expect("parent")).expect("dir");
    std::fs::write(path, text).expect("seed");
}

#[test]
fn a_dead_legacy_file_is_removed_and_a_live_one_kept() {
    let dir = tempfile::tempdir().expect("tempdir");
    let plugins = plugins(dir.path());
    let hooks = dir.path().join("home/.copilot/hooks");
    let gone = dir.path().join("old");
    let other = dir.path().join("other-channel");
    let dead = forwarder(&gone, "copilot", "lightcode-hook.ps1", false);
    let dead_sh = forwarder(&gone, "copilot", "lightcode-hook.sh", false);
    let legacy = hooks.join("lightcode-status.json");
    seed(
        &legacy,
        &json!({ "version": 1, "hooks": { "preToolUse": [{
            "type": "command", "timeoutSec": 5,
            "bash": format!("'{dead_sh}' preToolUse"),
            "powershell": format!("& '{dead}' preToolUse"),
        }] } })
        .to_string(),
    );
    let live = forwarder(&other, "copilot", "poracode-hook.exe", true);
    let current = hooks.join("poracode-status.json");
    let kept = json!({ "version": 1, "hooks": { "preToolUse": [
        { "type": "command", "bash": format!("'{live}' preToolUse") },
        // One shell's script still exists.
        { "type": "command", "bash": format!("'{live}' x"), "powershell": format!("& '{dead}' x") },
    ] } })
    .to_string();
    seed(&current, &kept);

    assert_eq!(plugins.repair_dead(), std::slice::from_ref(&legacy));
    assert!(!legacy.exists());
    assert_eq!(std::fs::read_to_string(&current).expect("read"), kept);
}

#[test]
fn only_dead_entries_leave_a_users_file() {
    let dir = tempfile::tempdir().expect("tempdir");
    let plugins = plugins(dir.path());
    let gone = dir.path().join("old");
    let dead = forwarder(&gone, "cursor", "lightcode-hook.cmd", false);
    let cursor = dir.path().join("home/.cursor/hooks.json");
    let theirs = [
        "say done".to_owned(),
        // Ours chained with the user's own command.
        format!("\"{dead}\" stop && say done"),
        // Not a path this can resolve.
        "~/.lightcode/agent-plugins/cursor/lightcode-hook.sh stop".to_owned(),
        "agent-plugins/cursor/lightcode-hook.sh stop".to_owned(),
    ];
    let mut entries: Vec<Value> = theirs
        .iter()
        .map(|command| json!({ "command": command }))
        .collect();
    entries.push(json!({ "command": format!("cmd.exe /d /s /c call \"{dead}\" stop") }));
    seed(
        &cursor,
        &json!({ "version": 1, "hooks": {
            "stop": entries,
            "preToolUse": [{ "command": format!("cmd.exe /d /s /c call \"{dead}\" preToolUse"), "matcher": "*" }],
        } })
        .to_string(),
    );
    let codex = dir.path().join("home/.codex/hooks.json");
    let script = forwarder(&gone, "codex", "forward.mjs", false);
    seed(
        &codex,
        &json!({ "hooks": { "Stop": [{ "hooks": [
            { "type": "command", "command": format!("node {} Stop", Value::from(script)) },
        ] }] } })
        .to_string(),
    );

    assert_eq!(plugins.repair_dead(), [codex.clone(), cursor.clone()]);
    let kept: Vec<Value> = theirs
        .iter()
        .map(|command| json!({ "command": command }))
        .collect();
    assert_eq!(
        json_file(&cursor),
        json!({ "version": 1, "hooks": { "stop": kept } })
    );
    assert_eq!(json_file(&codex), json!({ "hooks": {} }));
}

#[test]
fn a_file_that_does_not_parse_is_not_repaired() {
    let dir = tempfile::tempdir().expect("tempdir");
    let plugins = plugins(dir.path());
    let dead = forwarder(
        &dir.path().join("old"),
        "cursor",
        "lightcode-hook.sh",
        false,
    );
    let cursor = dir.path().join("home/.cursor/hooks.json");
    let broken = format!(
        "// mine\n{}",
        json!({ "hooks": { "stop": [{ "command": format!("'{dead}' stop") }] } })
    );
    seed(&cursor, &broken);

    assert!(plugins.repair_dead().is_empty());
    assert_eq!(std::fs::read_to_string(&cursor).expect("read"), broken);
}

#[test]
fn only_a_host_with_an_app_root_in_the_home_repairs_at_start() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mut plugins = plugins(dir.path());
    let home = dir.path().join("home");
    let serves = |plugins: &mut HookPlugins, root: PathBuf| {
        std::fs::create_dir_all(&root).expect("root");
        plugins.data_dir = root;
        plugins.serves_this_user()
    };
    std::fs::create_dir_all(&home).expect("home");
    assert!(serves(&mut plugins, home.join(".poracode.host-v1")));
    assert!(serves(&mut plugins, home.join(".poracode-nightly.host-v1")));
    // What tests and smoke sessions use.
    assert!(!serves(&mut plugins, dir.path().join("profile.host-v1")));
    assert!(!serves(&mut plugins, dir.path().join(".poracode.host-v1")));
    assert!(!serves(
        &mut plugins,
        home.join(".poracode-smoke/run/data.host-v1")
    ));
}

#[test]
fn retired_lightcode_plugin_scripts_are_removed_even_when_still_on_disk() {
    let dir = tempfile::tempdir().expect("tempdir");
    let plugins = plugins(dir.path());
    let home = dir.path().join("home");
    let scripts_dir = home.join(".claude/plugins/lightcode/scripts");

    let script = |name: &str| {
        let path = scripts_dir.join(name);
        seed(&path, "// still on disk\n");
        path
    };
    let on_post_tool = script("on-post-tool-use.mjs")
        .to_string_lossy()
        .replace('\\', "/");
    let on_stop = script("on-stop.mjs");
    let on_notif = script("on-notification.mjs")
        .to_string_lossy()
        .replace('\\', "/");

    let settings = home.join(".claude/settings.json");
    let stop_cmd = format!("node.exe '{}'", on_stop.display());
    seed(
        &settings,
        &format!(
            "\u{feff}{{\n  \"zeta\": {{ \"keep\":  [1,2] }},\n  \"model\": \"sonnet\",\n  \"hooks\": {},\n  \"enabledPlugins\": {{ \"example\": true }}\n}}\n",
            json!({
                "Notification": [
                    {
                        "matcher": "idle_prompt",
                        "hooks": [
                            { "type": "command", "command": format!("node \"{on_notif}\"") }
                        ]
                    }
                ],
                "PostToolUse": [
                    {
                        "hooks": [
                            { "type": "command", "command": format!("node \"{on_post_tool}\"") }
                        ]
                    }
                ],
                "Stop": [
                    {
                        "hooks": [
                            { "type": "command", "command": stop_cmd }
                        ]
                    }
                ]
            })
        ),
    );

    assert_eq!(plugins.repair_dead(), std::slice::from_ref(&settings));
    let raw = std::fs::read_to_string(&settings).expect("read");
    assert!(raw.starts_with('\u{feff}'), "BOM should be preserved");
    assert!(
        raw.contains(r#""zeta": { "keep":  [1,2] }"#),
        "unrelated formatting should be preserved: {raw}"
    );
    let after: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).expect("json");
    assert_eq!(after["model"], "sonnet");
    assert_eq!(after["enabledPlugins"]["example"], true);
    assert!(
        after.get("hooks").is_none(),
        "empty hooks object should be removed: {after}"
    );
    // Running again is a no-op.
    assert!(plugins.repair_dead().is_empty());
}

#[test]
fn retired_lightcode_cleanup_preserves_user_hooks_and_respects_claude_config_dir() {
    std::thread_local! {
        static CLAUDE_DIR: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let custom_config = dir.path().join("custom-claude");
    let on_stop = custom_config.join("plugins/lightcode/scripts/on-stop.mjs");
    seed(&on_stop, "// still on disk\n");
    let on_stop_str = on_stop.to_string_lossy().replace('\\', "/");

    let other_plugin = custom_config
        .join("plugins/other/scripts/on-stop.mjs")
        .to_string_lossy()
        .replace('\\', "/");

    let settings = custom_config.join("settings.json");
    let expected: Vec<Value> = [
        "say done".to_owned(),
        format!("node \"{on_stop_str}\" && say done"),
        format!("node \"{other_plugin}\""),
        "node \"plugins/lightcode/scripts/on-stop.mjs\"".to_owned(),
        "node \"~/.claude/plugins/lightcode/scripts/on-stop.mjs\"".to_owned(),
    ]
    .into_iter()
    .map(|command| json!({ "type": "command", "command": command }))
    .collect();
    let mut stop_hooks = expected.clone();
    stop_hooks.push(json!({
        "type": "command",
        "command": format!("node \"{}\"", on_stop.display())
    }));
    seed(
        &settings,
        &json!({
            "hooks": {
                "Stop": [{ "hooks": stop_hooks }]
            }
        })
        .to_string(),
    );

    let mut plugins = plugins(dir.path());
    plugins.variable = |name| {
        (name == "CLAUDE_CONFIG_DIR")
            .then(|| CLAUDE_DIR.with_borrow(Clone::clone))
            .flatten()
    };
    CLAUDE_DIR.set(Some(custom_config.to_string_lossy().into_owned()));
    let repaired = plugins.repair_dead();
    let _ = CLAUDE_DIR.take();

    assert_eq!(repaired, std::slice::from_ref(&settings));
    assert_eq!(
        json_file(&settings),
        json!({ "hooks": { "Stop": [{ "hooks": expected }] } })
    );
}
