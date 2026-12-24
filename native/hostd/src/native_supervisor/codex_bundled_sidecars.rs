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
    overrides_in(&codex_home(env, cwd)?, cwd, servers)
}

/// The same for a Codex home and project folder given as paths the host can
/// open, such as those of a WSL distribution.
pub(crate) fn overrides_in(
    home: &Path,
    project: &Path,
    servers: &[UserMcpServer],
) -> Option<Value> {
    detect(
        &[
            home.join("config.toml"),
            project.join(".codex").join("config.toml"),
        ],
        servers.iter().any(|server| server.name == "node_repl"),
    )
}

/// The overrides as `-c` arguments, for a launch with no thread config.
pub(crate) fn override_args(overrides: &Value) -> Vec<String> {
    let keys = overrides.as_object().into_iter().flat_map(|map| map.keys());
    keys.flat_map(|key| {
        let key = match key.strip_prefix("plugins.") {
            Some(plugin) => format!("plugins.\"{plugin}\""),
            None => key.clone(),
        };
        ["-c".to_owned(), format!("{key}.enabled=false")]
    })
    .collect()
}

fn codex_home(env: &BTreeMap<String, String>, cwd: &Path) -> Option<PathBuf> {
    let home = env
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("CODEX_HOME"))
        .map(|(_, value)| PathBuf::from(value.trim()))
        .or_else(|| std::env::var_os("CODEX_HOME").map(PathBuf::from))
        .filter(|path| !path.as_os_str().is_empty())
        .or_else(|| super::super::binary_exec::user_home_dir().map(|home| home.join(".codex")))?;
    Some(if home.is_absolute() {
        home
    } else {
        cwd.join(home)
    })
}

/// `-c` arguments that turn off the Browser plugin's skill for one launch that
/// has the host's own `browser` tools. The skill drives ChatGPT's in-app browser
/// and makes Codex reject those tools. The user's other skill switches are kept.
pub(crate) fn browser_skill_args(env: &BTreeMap<String, String>, cwd: &Path) -> Vec<String> {
    let Some(home) = codex_home(env, cwd) else {
        return Vec::new();
    };
    let versions = home.join("plugins/cache/openai-bundled/browser");
    let mut installed: Vec<String> = std::fs::read_dir(versions)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|version| {
            version
                .path()
                .join("skills")
                .join("control-in-app-browser")
                .join("SKILL.md")
        })
        .filter(|skill| skill.is_file())
        .map(|skill| skill.to_string_lossy().into_owned())
        .collect();
    if installed.is_empty() {
        return Vec::new();
    }
    installed.sort();
    let mut switches: Vec<(String, bool)> = Vec::new();
    for path in [
        home.join("config.toml"),
        cwd.join(".codex").join("config.toml"),
    ] {
        // Replacing an unreadable config with a partial list would lose switches.
        let Some(entries) = skill_switches(&path) else {
            return Vec::new();
        };
        for entry in entries {
            set_switch(&mut switches, entry);
        }
    }
    for skill in installed {
        set_switch(&mut switches, (skill, false));
    }
    let entries: Vec<String> = switches
        .iter()
        .map(|(path, enabled)| format!("{{ path = {}, enabled = {enabled} }}", json!(path)))
        .collect();
    vec![
        "-c".into(),
        format!("skills.config=[{}]", entries.join(", ")),
    ]
}

fn set_switch(switches: &mut Vec<(String, bool)>, (path, enabled): (String, bool)) {
    match switches.iter_mut().find(|(known, _)| *known == path) {
        Some(known) => known.1 = enabled,
        None => switches.push((path, enabled)),
    }
}

/// The `skills.config` entries of one file; `None` when it cannot be read.
fn skill_switches(path: &Path) -> Option<Vec<(String, bool)>> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(Vec::new()),
        Err(_) => return None,
    };
    let doc = raw.parse::<DocumentMut>().ok()?;
    let Some(config) = doc.get("skills").and_then(|skills| skills.get("config")) else {
        return Some(Vec::new());
    };
    let tables = config
        .as_array_of_tables()
        .into_iter()
        .flatten()
        .map(|entry| {
            Some((
                entry.get("path")?.as_str()?.to_owned(),
                entry.get("enabled")?.as_bool()?,
            ))
        });
    let inline = config.as_array().into_iter().flatten().map(|entry| {
        let entry = entry.as_inline_table()?;
        Some((
            entry.get("path")?.as_str()?.to_owned(),
            entry.get("enabled")?.as_bool()?,
        ))
    });
    Some(tables.chain(inline).flatten().collect())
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
    fn the_bundled_browser_skill_is_switched_off_beside_the_users_switches() {
        let dir = tempfile::tempdir().expect("directory");
        let home = dir.path().join("profile");
        let env = BTreeMap::from([("CODEX_HOME".into(), home.to_string_lossy().into_owned())]);
        assert!(browser_skill_args(&env, dir.path()).is_empty());
        let skill = home
            .join("plugins/cache/openai-bundled/browser")
            .join("1.0")
            .join("skills")
            .join("control-in-app-browser");
        std::fs::create_dir_all(&skill).expect("plugin");
        std::fs::write(skill.join("SKILL.md"), "skill").expect("skill");
        std::fs::write(
            home.join("config.toml"),
            "[[skills.config]]\npath = \"mine\"\nenabled = false\n",
        )
        .expect("config");
        let args = browser_skill_args(&env, dir.path());
        assert_eq!(args[0], "-c");
        let parsed: DocumentMut = args[1].parse().expect("TOML override");
        let entries = parsed["skills"]["config"].as_array().expect("array");
        let switch = |index: usize| {
            let entry = entries
                .get(index)
                .and_then(|e| e.as_inline_table())
                .expect("entry");
            (
                entry
                    .get("path")
                    .and_then(|v| v.as_str())
                    .expect("path")
                    .to_owned(),
                entry.get("enabled").and_then(|v| v.as_bool()),
            )
        };
        assert_eq!(switch(0), ("mine".to_owned(), Some(false)));
        assert!(switch(1).0.ends_with("SKILL.md"));
        assert_eq!(switch(1).1, Some(false));
        std::fs::write(home.join("config.toml"), "[invalid").expect("config");
        assert!(browser_skill_args(&env, dir.path()).is_empty());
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
