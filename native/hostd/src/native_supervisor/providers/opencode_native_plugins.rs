//! The plugins OpenCode has active itself, which stand in for the Poracode
//! skills that do the same job.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use super::skill_support::NativePlugin;
use crate::native_supervisor::agent_cli::AgentTarget;
use crate::native_supervisor::detection::providers::opencode::{
    resolve_opencode_binary, start_opencode_server,
};

/// What a server of this host's own reports; empty when it cannot be asked.
/// Such a server cannot be started inside a distribution.
pub(super) fn list(target: &AgentTarget, env: &BTreeMap<String, String>) -> Vec<NativePlugin> {
    if *target != AgentTarget::Native {
        return Vec::new();
    }
    let Some(server) =
        resolve_opencode_binary(None).and_then(|(binary, _)| start_opencode_server(&binary, env))
    else {
        return Vec::new();
    };
    server.api.await_activation();
    server
        .api
        .get("/api/plugin")
        .map(|document| parse(&document))
        .unwrap_or_default()
}

/// Every name an active local or package plugin goes by.
fn parse(document: &Value) -> Vec<NativePlugin> {
    let mut found = Vec::new();
    let mut seen = BTreeSet::new();
    let mut add = |name: Option<&str>, root: &str| {
        let name = name.map(str::trim).filter(|name| !name.is_empty());
        if let Some(name) = name.filter(|_| !root.trim().is_empty())
            && seen.insert((name.to_owned(), root.trim().to_owned()))
        {
            found.push(NativePlugin {
                name: name.to_owned(),
                root: root.trim().to_owned(),
            });
        }
    };
    for plugin in document["data"].as_array().into_iter().flatten() {
        if plugin["state"]["status"] != "active" {
            continue;
        }
        let source = &plugin["source"];
        let id = plugin["id"].as_str();
        match source["type"].as_str() {
            Some("local") => {
                let root = source["path"].as_str().unwrap_or_default();
                add(id, root);
                add(
                    root.trim_end_matches(['/', '\\'])
                        .rsplit(['/', '\\'])
                        .next(),
                    root,
                );
            }
            Some("package") => {
                let package = package_name(source["target"].as_str().unwrap_or_default());
                add(Some(package), package);
                add(package.rsplit('/').next(), package);
                add(id, package);
            }
            _ => {}
        }
    }
    found
}

/// The target without its version: `@scope/name@1` is `@scope/name`.
fn package_name(target: &str) -> &str {
    let target = target.trim();
    let from = if target.starts_with('@') {
        match target.find('/') {
            Some(slash) => slash + 1,
            None => return target,
        }
    } else {
        0
    };
    target[from..]
        .find('@')
        .map_or(target, |at| &target[..from + at])
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn active_plugins_are_known_by_each_of_their_names() {
        let listed = json!({"data":[
            {"id":"goal", "state":{"status":"active"},
             "source":{"type":"package", "target":"@vendor/goal-plugin@1.2.0"}},
            {"id":"mine", "state":{"status":"active"},
             "source":{"type":"local", "path":"/plugins/browser/"}},
            {"id":"off", "state":{"status":"failed"},
             "source":{"type":"local", "path":"/plugins/off"}},
            {"id":"builtin", "state":{"status":"active"}, "source":{"type":"builtin"}},
        ]});
        let names: Vec<_> = parse(&listed)
            .into_iter()
            .map(|plugin| (plugin.name, plugin.root))
            .collect();
        let pair = |name: &str, root: &str| (name.to_owned(), root.to_owned());
        assert_eq!(
            names,
            [
                pair("@vendor/goal-plugin", "@vendor/goal-plugin"),
                pair("goal-plugin", "@vendor/goal-plugin"),
                pair("goal", "@vendor/goal-plugin"),
                pair("mine", "/plugins/browser/"),
                pair("browser", "/plugins/browser/"),
            ]
        );
        let support = super::super::skill_support::skill_support("opencode").expect("opencode");
        assert!(support.native_plugins.is_some());
    }
}
