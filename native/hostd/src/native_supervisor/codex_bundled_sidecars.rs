use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use toml_edit::DocumentMut;

use super::UserMcpServer;

const SUPPRESSED_PLUGINS: [&str; 4] = [
    "codex-app-tools@openai-bundled",
    "unified-computer-use@openai-bundled",
    "computer-use@openai-bundled",
    "chrome@openai-bundled",
];

pub(super) fn overrides(
    env: &BTreeMap<String, String>,
    cwd: &Path,
    servers: &[UserMcpServer],
) -> Option<Value> {
    let home = env
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("CODEX_HOME"))
        .map(|(_, value)| PathBuf::from(value.trim()))
        .or_else(|| std::env::var_os("CODEX_HOME").map(PathBuf::from))
        .filter(|path| !path.as_os_str().is_empty())
        .or_else(|| super::super::binary_exec::user_home_dir().map(|home| home.join(".codex")))?;
    let home = if home.is_absolute() {
        home
    } else {
        cwd.join(home)
    };
    detect(
        &[
            home.join("config.toml"),
            cwd.join(".codex").join("config.toml"),
        ],
        servers.iter().any(|server| server.name == "node_repl"),
    )
}

fn detect(paths: &[PathBuf], user_node_repl: bool) -> Option<Value> {
    let mut enabled_plugins = BTreeSet::new();
    let mut node_enabled = None;
    let mut node_command = None;
    let mut node_url = None;
    for path in paths {
        let mut raw = String::new();
        let Ok(file) = std::fs::File::open(path) else {
            continue;
        };
        if file
            .take(4 * 1024 * 1024 + 1)
            .read_to_string(&mut raw)
            .is_err()
            || raw.len() > 4 * 1024 * 1024
        {
            continue;
        }
        let Ok(doc) = raw.parse::<DocumentMut>() else {
            continue;
        };
        if let Some(plugins) = doc.get("plugins").and_then(|item| item.as_table_like()) {
            for (id, plugin) in plugins.iter() {
                match plugin.get("enabled").and_then(|item| item.as_bool()) {
                    Some(true) => {
                        enabled_plugins.insert(id.to_owned());
                    }
                    Some(false) => {
                        enabled_plugins.remove(id);
                    }
                    None => {}
                }
            }
        }
        if let Some(node) = doc
            .get("mcp_servers")
            .and_then(|item| item.get("node_repl"))
        {
            if let Some(value) = node.get("enabled") {
                node_enabled = value.as_bool();
            }
            if let Some(value) = node.get("command") {
                node_command = value.as_str().map(str::to_owned);
            }
            if let Some(value) = node.get("url") {
                node_url = value.as_str().map(str::to_owned);
            }
        }
    }
    let mut config = serde_json::Map::new();
    for plugin in SUPPRESSED_PLUGINS {
        if enabled_plugins.contains(plugin) {
            config.insert(format!("plugins.{plugin}"), json!({ "enabled": false }));
        }
    }
    let bundled_node = node_enabled != Some(false)
        && node_url.as_deref().is_none_or(|url| url.trim().is_empty())
        && node_command.as_deref().is_some_and(|command| {
            let name = command
                .trim()
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or_default();
            ["cua_node", "cua_repl", "cua_node.exe", "cua_repl.exe"]
                .iter()
                .any(|candidate| name.eq_ignore_ascii_case(candidate))
        });
    if bundled_node && !user_node_repl {
        config.insert("mcp_servers.node_repl".into(), json!({ "enabled": false }));
    }
    (!config.is_empty()).then_some(Value::Object(config))
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn honors_home_project_precedence_and_user_node_repl() {
        let dir = tempfile::tempdir().expect("directory");
        let home = dir.path().join("home.toml");
        let project = dir.path().join("project.toml");
        std::fs::write(
            &home,
            r#"
[plugins."codex-app-tools@openai-bundled"]
enabled = true
[plugins."chrome@openai-bundled"]
enabled = true
[plugins."github@openai-curated"]
enabled = true
[mcp_servers.node_repl]
command = "C:/Codex/cua_node.exe"
"#,
        )
        .expect("home");
        std::fs::write(
            &project,
            r#"
[plugins."chrome@openai-bundled"]
enabled = false
[mcp_servers.node_repl]
enabled = true
"#,
        )
        .expect("project");
        let paths = [home, project];
        let config = detect(&paths, false).expect("overrides");
        assert_eq!(
            config,
            json!({
                "plugins.codex-app-tools@openai-bundled": { "enabled": false },
                "mcp_servers.node_repl": { "enabled": false }
            })
        );
        let config = detect(&paths, true).expect("plugin override");
        assert!(config.get("mcp_servers.node_repl").is_none());
    }

    #[test]
    fn leaves_custom_remote_disabled_and_malformed_configs_untouched() {
        let dir = tempfile::tempdir().expect("directory");
        let home = dir.path().join("config.toml");
        for raw in [
            "[mcp_servers.node_repl]\ncommand = \"node\"\nargs = [\"cua_node\"]",
            "[mcp_servers.node_repl]\nurl = \"https://example.test/mcp\"",
            "[mcp_servers.node_repl]\ncommand = \"cua_node\"\nenabled = false",
            "[invalid",
        ] {
            std::fs::write(&home, raw).expect("fixture");
            assert!(detect(std::slice::from_ref(&home), false).is_none());
        }
    }

    #[test]
    fn explicit_codex_home_wins_over_project_and_no_files_are_written() {
        let dir = tempfile::tempdir().expect("directory");
        let home = dir.path().join("profile");
        let project = dir.path().join("project");
        std::fs::create_dir_all(&home).expect("home");
        std::fs::create_dir_all(project.join(".codex")).expect("project");
        std::fs::write(
            home.join("config.toml"),
            "[mcp_servers.node_repl]\ncommand = \"cua_node\"",
        )
        .expect("home config");
        std::fs::write(
            project.join(".codex/config.toml"),
            "[mcp_servers.node_repl]\ncommand = \"custom_repl\"",
        )
        .expect("project config");
        let env = BTreeMap::from([("CODEX_HOME".into(), home.to_string_lossy().into_owned())]);
        assert!(overrides(&env, &project, &[]).is_none());
        assert_eq!(
            std::fs::read_to_string(home.join("config.toml")).expect("read"),
            "[mcp_servers.node_repl]\ncommand = \"cua_node\""
        );
    }
}
