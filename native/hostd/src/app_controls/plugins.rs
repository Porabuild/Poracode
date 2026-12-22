//! Tools for installed Agent Plugin packages and their switches.

mod catalog;
mod state;
#[cfg(test)]
mod tests;

use serde_json::{Map, Value, json};

use self::state::Plugin;
pub(super) use self::state::merged_overrides;
use super::arg_values::{choice, only, opt_bool, opt_str};
use super::{AppControlsMcpServer, McpThreadIdentity, ToolSpec, req_str, tool};
use crate::db::HOME_PROJECT_ID;
use crate::native_supervisor::skills_plugins::is_valid_plugin_name;

const MAX_QUERY: usize = 200;

pub(super) fn specs() -> Vec<ToolSpec> {
    let text = json!({ "type": "string", "minLength": 1 });
    let mut specs = vec![
        tool(
            "list_plugins",
            "plugins",
            "List Agent Plugin packages already present on this host, including bundled, user and project packages, activation state, platform support, skills and MCP server names. Defaults to the calling thread's project. Pass projectId to inspect a different project, or a query to filter. Use list_plugin_catalogs for packages available from the marketplace.",
            false,
            false,
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "projectId": text,
                    "query": { "type": "string", "minLength": 1, "maxLength": MAX_QUERY },
                },
            }),
        ),
        tool(
            "configure_plugin",
            "plugins",
            "Enable or disable an available plugin, or one of its skills or MCP servers. Use names from list_plugins. Settings are host-wide; projectId only selects which package to resolve. For project-specific enablement use update_project with plugins. For a contribution pass target and contributionId. The user's authorization is required. Changes apply on the next thread launch.",
            false,
            false,
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["pluginName", "enabled"],
                "properties": {
                    "pluginName": text,
                    "projectId": text,
                    "enabled": { "type": "boolean" },
                    "target": { "type": "string", "enum": ["plugin", "skill", "mcp-server"], "default": "plugin" },
                    "contributionId": text,
                },
            }),
        ),
    ];
    specs.extend(catalog::specs());
    specs
}

fn plugin_name<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    let name = req_str(args, key)?;
    if !is_valid_plugin_name(name) {
        return Err(format!("{key} is not a plugin name."));
    }
    Ok(name)
}

impl AppControlsMcpServer {
    /// `None` when the operation is not a plugin tool.
    pub(super) fn plugin_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        Some(match name {
            "list_plugins" => self.list_plugins(args, identity),
            "configure_plugin" => self.configure_plugin(args, identity),
            "list_plugin_catalogs" => self.list_plugin_catalogs(args),
            "manage_plugin_catalog" => self.manage_plugin_catalog(args),
            "inspect_plugin_package" => self.inspect_plugin_package(args),
            "install_plugin" => self.install_plugin(args),
            "remove_plugin_package" => self.remove_plugin_package(args),
            _ => return None,
        })
    }

    /// The project `projectId` names, or else the calling thread's. The Home
    /// project has no packages of its own.
    fn plugin_project(
        &self,
        project_id: Option<&str>,
        identity: &McpThreadIdentity,
    ) -> Result<Option<Value>, String> {
        if let Some(id) = project_id {
            return if id == HOME_PROJECT_ID {
                Ok(None)
            } else {
                self.require_project(id).map(Some)
            };
        }
        let Some(thread) = self.caller_thread(identity)? else {
            return Ok(None);
        };
        match thread["projectId"].as_str() {
            Some(id) if id != HOME_PROJECT_ID => Ok(self.require_project(id).ok()),
            _ => Ok(None),
        }
    }

    fn loaded_plugins(&self, project: Option<&Value>) -> Result<Vec<Value>, String> {
        let payload = project.map_or_else(
            || json!({}),
            |project| json!({ "projectLocation": project["location"] }),
        );
        let mut listed = self.call_supervisor("listPlugins", payload)?;
        Ok(listed["plugins"]
            .as_array_mut()
            .map(std::mem::take)
            .unwrap_or_default())
    }

    fn installed_plugins(&self) -> Result<Map<String, Value>, String> {
        let installed = self.settings.read_field("installedPlugins")?;
        Ok(installed.as_object().cloned().unwrap_or_default())
    }

    fn edit_installed_plugins(
        &self,
        edit: impl FnOnce(&mut Map<String, Value>) -> Result<(), String>,
    ) -> Result<(), String> {
        self.settings.edit_field("installedPlugins", |current| {
            let mut installed = current.as_object().cloned().unwrap_or_default();
            edit(&mut installed)?;
            Ok(Value::Object(installed))
        })
    }

    /// Describes plugins as the next launch in `project` would see them, with
    /// the calling thread's own switches when it belongs there.
    fn plugin_descriptions<'a>(
        &self,
        project: Option<&'a Value>,
        identity: &McpThreadIdentity,
    ) -> Result<impl Fn(&Value) -> Value + use<'a>, String> {
        let installed = self.installed_plugins()?;
        let thread = self.caller_thread(identity)?.filter(|thread| {
            let id = &thread["projectId"];
            project.map_or_else(|| id == HOME_PROJECT_ID, |project| *id == project["id"])
        });
        let overrides = merged_overrides(project, thread.as_ref());
        Ok(move |plugin: &Value| {
            let location = project.map(|project| &project["location"]);
            Plugin(plugin).describe(&installed, &overrides, location)
        })
    }

    fn list_plugins(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        only(args, &["projectId", "query"])?;
        let query = opt_str(args, "query")?.map(|query| query.trim().to_lowercase());
        if query
            .as_ref()
            .is_some_and(|query| query.is_empty() || query.chars().count() > MAX_QUERY)
        {
            return Err(format!("query must be 1 to {MAX_QUERY} characters."));
        }
        let project = self.plugin_project(opt_str(args, "projectId")?, identity)?;
        let describe = self.plugin_descriptions(project.as_ref(), identity)?;
        let plugins: Vec<Value> = self
            .loaded_plugins(project.as_ref())?
            .iter()
            .filter(|plugin| {
                query.as_ref().is_none_or(|query| {
                    [
                        &plugin["name"],
                        &plugin["poracode"]["title"],
                        &plugin["manifest"]["description"],
                    ]
                    .iter()
                    .filter_map(|value| value.as_str())
                    .any(|value| value.to_lowercase().contains(query))
                })
            })
            .map(describe)
            .collect();
        let mut result = json!({ "plugins": plugins });
        if let Some(project) = project {
            result["projectId"] = project["id"].clone();
        }
        Ok(result)
    }

    fn configure_plugin(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        only(
            args,
            &[
                "pluginName",
                "projectId",
                "enabled",
                "target",
                "contributionId",
            ],
        )?;
        let name = plugin_name(args, "pluginName")?;
        let enabled = opt_bool(args, "enabled")?.ok_or_else(|| "enabled is required".to_owned())?;
        let target = if args["target"].is_null() {
            "plugin"
        } else {
            choice(args, "target", &["plugin", "skill", "mcp-server"])?
        };
        let contribution = opt_str(args, "contributionId")?;
        let project_id = opt_str(args, "projectId")?;
        // Without projectId the switch is resolved against host packages only.
        let project = match project_id {
            Some(_) => self.plugin_project(project_id, identity)?,
            None => None,
        };
        let plugins = self.loaded_plugins(project.as_ref())?;
        let plugin = plugins
            .iter()
            .find(|plugin| plugin["name"] == name)
            .map(Plugin)
            .ok_or_else(|| {
                format!("Plugin \"{name}\" not found. Call list_plugins to see available packages.")
            })?;
        if !enabled && plugin.always_enabled() {
            return Err("This bundled plugin and its contributions are always enabled.".to_owned());
        }
        let location = project.as_ref().map(|project| &project["location"]);
        if enabled && !plugin.supported(location) {
            return Err(
                "This plugin does not support the selected host or project environment.".to_owned(),
            );
        }
        let contribution = match (target, contribution) {
            ("plugin", None) => None,
            ("plugin", Some(_)) => {
                return Err("contributionId applies only to a skill or MCP server.".to_owned());
            }
            ("skill", Some(id)) if plugin.has_skill(id) => Some(("disabledSkillIds", id)),
            ("skill", _) => {
                return Err(
                    "Skill not found in this plugin. Use a skill folder from list_plugins."
                        .to_owned(),
                );
            }
            (_, Some(id)) if plugin.has_mcp_server(id) => Some(("disabledMcpServerNames", id)),
            _ => {
                return Err(
                    "MCP server not found in this plugin. Use a server name from list_plugins."
                        .to_owned(),
                );
            }
        };
        self.edit_installed_plugins(|installed| match contribution {
            None => {
                plugin.set_enabled(installed, enabled);
                Ok(())
            }
            Some((field, id)) => plugin.set_contribution(installed, field, id, enabled),
        })?;
        let describe = self.plugin_descriptions(project.as_ref(), identity)?;
        let mut result = json!({ "plugin": describe(plugin.0), "target": target });
        if let Some((_, id)) = contribution {
            result["contributionId"] = json!(id);
        }
        Ok(result)
    }
}
