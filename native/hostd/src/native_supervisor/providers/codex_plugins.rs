//! The plugins Codex has enabled itself, which stand in for the Poracode skills
//! that do the same job.

use std::collections::BTreeMap;
use std::time::Duration;

use serde_json::Value;

use super::skill_support::NativePlugin;
use crate::native_supervisor::agent_cli::AgentTarget;

/// What `codex plugin list` reports for the account `env` selects; empty when
/// it cannot be asked.
pub(super) fn list(target: &AgentTarget, env: &BTreeMap<String, String>) -> Vec<NativePlugin> {
    let timeout = Duration::from_secs(15);
    target
        .run("codex", &["plugin", "list", "--json"], env, timeout)
        .map(|output| parse(&output))
        .unwrap_or_default()
}

fn parse(output: &str) -> Vec<NativePlugin> {
    let document: Value = serde_json::from_str(output).unwrap_or_default();
    document["installed"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|entry| entry["installed"] == true && entry["enabled"] == true)
        .filter_map(|entry| {
            Some(NativePlugin {
                name: entry["name"].as_str()?.to_owned(),
                root: entry["source"]["path"].as_str()?.to_owned(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_enabled_installed_plugins_are_reported() {
        let output = r#"{"installed":[
            {"name":"browser","installed":true,"enabled":true,"source":{"path":"/p/browser"}},
            {"name":"off","installed":true,"enabled":false,"source":{"path":"/p/off"}},
            {"name":"pathless","installed":true,"enabled":true}]}"#;
        let names: Vec<_> = parse(output)
            .into_iter()
            .map(|plugin| plugin.name)
            .collect();
        assert_eq!(names, ["browser"]);
        assert!(parse("not json").is_empty());
    }
}
