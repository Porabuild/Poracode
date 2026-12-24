//! Swaps a Poracode plugin skill for the same skill of a plugin the provider
//! has of its own, so the provider invokes that one.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::super::agent_cli::AgentTarget;
use super::super::providers::skill_support::{Invocation, NativePlugin, NativePluginSource};
use super::SkillsPluginsService;

/// How long one answer serves the prompts that follow it.
const FRESH_FOR: Duration = Duration::from_secs(60);

type Lister = dyn Fn(&NativePluginSource, &AgentTarget, &BTreeMap<String, String>) -> Vec<NativePlugin>
    + Send
    + Sync;
type Listed = (Instant, Arc<Vec<NativePlugin>>);

pub(super) struct NativePlugins {
    pub(super) list: Box<Lister>,
    /// By agent kind and distribution.
    listed: Mutex<BTreeMap<(String, Option<String>), Listed>>,
}

impl Default for NativePlugins {
    fn default() -> Self {
        Self {
            // Unit tests never run a developer's provider CLI.
            list: Box::new(|source, target, env| {
                if cfg!(test) {
                    return Vec::new();
                }
                (source.list)(target, env)
            }),
            listed: Mutex::default(),
        }
    }
}

impl NativePlugins {
    /// The last answer for this agent, however old.
    pub(super) fn known(&self, agent_kind: &str, distro: Option<&str>) -> Arc<Vec<NativePlugin>> {
        let listed = self.listed.lock().unwrap_or_else(|p| p.into_inner());
        listed
            .get(&(agent_kind.to_owned(), distro.map(str::to_owned)))
            .map(|(_, plugins)| Arc::clone(plugins))
            .unwrap_or_default()
    }

    pub(super) fn current(
        &self,
        agent_kind: &str,
        distro: Option<&str>,
        source: &NativePluginSource,
        env: &BTreeMap<String, String>,
    ) -> Arc<Vec<NativePlugin>> {
        let key = (agent_kind.to_owned(), distro.map(str::to_owned));
        let fresh = self
            .listed
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&key)
            .filter(|(at, _)| at.elapsed() < FRESH_FOR)
            .map(|(_, plugins)| Arc::clone(plugins));
        if let Some(plugins) = fresh {
            return plugins;
        }
        let target = distro.map_or(AgentTarget::Native, |distro| {
            AgentTarget::Wsl(distro.to_owned())
        });
        let plugins = Arc::new((self.list)(source, &target, env));
        self.listed
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(key, (Instant::now(), Arc::clone(&plugins)));
        plugins
    }
}

/// The native plugin and skill that replace a plugin skill, as the plugin's
/// manifest names them.
pub(super) struct Replacement {
    /// Native plugin names that qualify, in order of preference.
    plugins: Vec<String>,
    skill: String,
}

impl SkillsPluginsService {
    /// What could replace `segment`, if its plugin declares a native skill.
    pub(super) fn replacement(
        &self,
        project_location: &Value,
        segment: &Value,
    ) -> Option<Replacement> {
        let (id, name) = (segment["pluginId"].as_str()?, segment["name"].as_str()?);
        let project = super::extract_project_path(project_location);
        let plugin = self
            .collect_loaded_plugins(project.as_deref())
            .into_iter()
            .find(|plugin| plugin["name"] == id)?;
        let own = &plugin["poracode"];
        let policy = &own["skills"][name];
        let folders: Vec<&str> = plugin["skills"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|skill| skill["folder"].as_str())
            .collect();
        let core = match own["coreSkill"].as_str() {
            Some(core) => Some(core),
            None => folders
                .iter()
                .find(|folder| **folder == id)
                .or_else(|| (folders.len() == 1).then(|| &folders[0]))
                .copied(),
        };
        let skill = policy["nativeSkill"].as_str().or_else(|| {
            own["nativeCoreSkill"]
                .as_str()
                .filter(|_| core == Some(name))
        })?;
        let plugins = match policy["nativePluginName"].as_str() {
            Some(native) => vec![native.to_owned()],
            None => std::iter::once(id)
                .chain(
                    own["nativePluginNames"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str),
                )
                .map(str::to_owned)
                .collect(),
        };
        Some(Replacement {
            plugins,
            skill: skill.to_owned(),
        })
    }
}

impl Replacement {
    /// Points `segment` at the native skill when one of the plugins is there.
    pub(super) fn apply(&self, installed: &[NativePlugin], segment: &mut Value) -> bool {
        let Some(plugin) = self
            .plugins
            .iter()
            .find_map(|name| installed.iter().find(|plugin| &plugin.name == name))
        else {
            return false;
        };
        let separator = if plugin.root.contains('\\') {
            '\\'
        } else {
            '/'
        };
        let path = [
            plugin.root.trim_end_matches(['/', '\\']),
            "skills",
            &self.skill,
            super::SKILL_FILE_NAME,
        ]
        .join(&separator.to_string());
        let invocation = segment["invocation"].as_str().unwrap_or_default();
        let form = if invocation.starts_with('$') {
            Invocation::Dollar
        } else if invocation.starts_with("/skill:") {
            Invocation::Skill
        } else if invocation.starts_with('/') {
            Invocation::Slash
        } else {
            Invocation::Prompt
        };
        segment["invocation"] = json!(form.text(&self.skill));
        segment["name"] = json!(self.skill);
        segment["path"] = json!(path);
        true
    }
}
