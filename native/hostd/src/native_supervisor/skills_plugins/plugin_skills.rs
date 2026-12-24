//! Which plugin skills may be used. A package on disk is not enough: it may be
//! switched off, or have come with a repository.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use super::import::resolve_existing;
use super::roots::canonical;
use super::{SkillsPluginsService, extract_project_path, plugin_allows};
use crate::native_supervisor::git_workspace::strip_windows_verbatim;
use crate::native_supervisor::wsl::location_unc_path;

pub(super) struct PluginSkill {
    pub(super) name: String,
    pub(super) title: String,
    /// The folder that holds the plugin's skills.
    pub(super) root: PathBuf,
    pub(super) folder: PathBuf,
    pub(super) enabled: bool,
}

impl SkillsPluginsService {
    /// The skills of every plugin installed on this host that runs in the
    /// project. `enabled` is false for a skill, or a whole plugin, switched off.
    pub(super) fn plugin_skills(
        &self,
        project_location: Option<&Map<String, Value>>,
        overrides: &Value,
    ) -> Vec<PluginSkill> {
        self.skills_of_plugins(project_location, overrides)
            .into_iter()
            .filter_map(|(skill, usable)| usable.then_some(skill))
            .collect()
    }

    /// `segments` without the skills of plugins that may not be used here.
    pub(crate) fn permitted_segments(
        &self,
        project_location: &Value,
        overrides: &Value,
        segments: &Value,
    ) -> Value {
        let Some(list) = segments
            .as_array()
            .filter(|list| list.iter().any(|segment| segment["path"].is_string()))
        else {
            return segments.clone();
        };
        let skills = self.skills_of_plugins(project_location.as_object(), overrides);
        let distro = project_location["distro"].as_str();
        let permitted = |segment: &&Value| {
            let Some(path) = segment["path"]
                .as_str()
                .filter(|_| segment["kind"] == "skill")
            else {
                return true;
            };
            let file = resolve_existing(&host_path(path, distro));
            // Outside a plugin the path is the user's own business.
            !skills
                .iter()
                .any(|(skill, _)| file.starts_with(canonical(&skill.root)))
                || skills.iter().any(|(skill, usable)| {
                    *usable
                        && skill.enabled
                        && file.parent() == Some(canonical(&skill.folder).as_path())
                })
        };
        Value::Array(list.iter().filter(permitted).cloned().collect())
    }

    /// Every plugin skill found, and whether its plugin is installed and
    /// supported here.
    fn skills_of_plugins(
        &self,
        project_location: Option<&Map<String, Value>>,
        overrides: &Value,
    ) -> Vec<(PluginSkill, bool)> {
        let location = project_location.map(|location| Value::Object(location.clone()));
        let project = location.as_ref().and_then(extract_project_path);
        let installed = (self.installed_plugins)();
        let platform = match std::env::consts::OS {
            "windows" => "win32",
            "macos" => "darwin",
            os => os,
        };
        let mut skills = Vec::new();
        for plugin in self.collect_loaded_plugins(project.as_deref()) {
            let Some(name) = plugin["name"].as_str() else {
                continue;
            };
            let own = &plugin["poracode"];
            let bundled = plugin["source"] == "bundled";
            let always = bundled && own["alwaysEnabled"] == true;
            let state = &installed[name];
            // Tool plugins that ship with the app are installed from the start.
            let built_in_tool = bundled
                && plugin["mcpServers"].as_array().is_none_or(Vec::is_empty)
                && own["builtInMcpServerIds"]
                    .as_array()
                    .is_some_and(|ids| !ids.is_empty());
            let enabled = always
                || overrides[name].as_bool().unwrap_or_else(|| {
                    state["enabled"]
                        .as_bool()
                        .unwrap_or(state.is_object() || own["defaultEnabled"] == true)
                });
            let usable = (always || built_in_tool || state.is_object())
                && plugin_allows(&own["platforms"], platform)
                && location.as_ref().is_none_or(|location| {
                    plugin_allows(
                        &own["projectKinds"],
                        location["kind"].as_str().unwrap_or(""),
                    )
                });
            let title = own["title"].as_str().unwrap_or(name);
            for skill in plugin["skills"].as_array().into_iter().flatten() {
                let (Some(id), Some(path)) = (skill["folder"].as_str(), skill["path"].as_str())
                else {
                    continue;
                };
                let folder = strip_windows_verbatim(Path::new(path));
                let switched_off = !always
                    && state["disabledSkillIds"]
                        .as_array()
                        .is_some_and(|ids| ids.iter().any(|off| off == id));
                skills.push((
                    PluginSkill {
                        name: name.to_owned(),
                        title: title.to_owned(),
                        root: folder.parent().unwrap_or(&folder).to_owned(),
                        folder,
                        enabled: enabled && !switched_off,
                    },
                    usable,
                ));
            }
        }
        skills
    }
}

/// A path as this host opens it: `/mnt/c/a`, how a distribution names a Windows
/// folder, is `C:\a`, and its own folders are network paths.
fn host_path(path: &str, distro: Option<&str>) -> PathBuf {
    let drive = path.strip_prefix("/mnt/").filter(|_| cfg!(windows));
    match drive.and_then(|rest| rest.split_once('/')) {
        Some((drive, rest)) if drive.len() == 1 => {
            let mut host = PathBuf::from(format!("{drive}:\\"));
            host.extend(rest.split('/'));
            host
        }
        _ => match distro.filter(|_| path.starts_with('/')) {
            Some(distro) => location_unc_path(distro, path).into(),
            None => Path::new(path).to_owned(),
        },
    }
}

#[cfg(test)]
mod tests;
