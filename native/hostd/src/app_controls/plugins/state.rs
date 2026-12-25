//! The rules of `src/shared/plugins/catalog.ts` over a loaded package.

use serde_json::{Map, Value, json};

fn allows(allowed: &Value, value: &str) -> bool {
    allowed
        .as_array()
        .is_none_or(|allowed| allowed.iter().any(|entry| entry == value))
}

/// Project switches beneath the thread's own choices.
pub(in crate::app_controls) fn merged_overrides(
    project: Option<&Value>,
    thread: Option<&Value>,
) -> Map<String, Value> {
    let mut overrides = Map::new();
    let layers = [
        project.map(|project| &project["pluginOverrides"]),
        thread.map(|thread| &thread["config"]["pluginOverrides"]),
    ];
    for layer in layers.into_iter().flatten() {
        if let Some(layer) = layer.as_object() {
            overrides.extend(layer.clone());
        }
    }
    overrides
}

/// Whether a listed package counts as installed. Bundled tool and always-on
/// packages do before the user changes anything.
pub(in crate::app_controls) fn is_installed(plugin: &Value, installed: &Value) -> bool {
    let none = Map::new();
    Plugin(plugin)
        .resolve(installed.as_object().unwrap_or(&none), &none)
        .is_some()
}

/// One package as `listPlugins` returns it.
pub(super) struct Plugin<'a>(pub(super) &'a Value);

impl Plugin<'_> {
    fn name(&self) -> &str {
        self.0["name"].as_str().unwrap_or("")
    }

    fn extension(&self) -> &Value {
        &self.0["poracode"]
    }

    fn items(&self, key: &str) -> impl Iterator<Item = &Value> {
        self.0[key].as_array().into_iter().flatten()
    }

    fn version(&self) -> &str {
        self.0["manifest"]["version"].as_str().unwrap_or("0.0.0")
    }

    /// Bundled plugins the user cannot switch off.
    pub(super) fn always_enabled(&self) -> bool {
        self.0["source"] == "bundled" && self.extension()["alwaysEnabled"] == true
    }

    /// Bundled packages whose only servers are built in count as installed.
    fn built_in_tool(&self) -> bool {
        self.0["source"] == "bundled"
            && self.extension()["builtInMcpServerIds"]
                .as_array()
                .is_some_and(|ids| !ids.is_empty())
            && self.items("mcpServers").next().is_none()
    }

    pub(super) fn supported(&self, location: Option<&Value>) -> bool {
        allows(&self.extension()["platforms"], crate::platform_name())
            && location.is_none_or(|location| {
                location["kind"]
                    .as_str()
                    .is_none_or(|kind| allows(&self.extension()["projectKinds"], kind))
            })
    }

    pub(super) fn has_skill(&self, folder: &str) -> bool {
        self.items("skills").any(|skill| skill["folder"] == folder)
    }

    pub(super) fn has_mcp_server(&self, name: &str) -> bool {
        self.items("mcpServers")
            .any(|server| server["name"] == name)
    }

    fn default_state(&self) -> Value {
        json!({
            "version": self.version(),
            "enabled": self.extension()["defaultEnabled"] == true,
            "disabledSkillIds": [],
            "disabledMcpServerNames": [],
        })
    }

    /// The install state every consumer reads through; `None` when not installed.
    fn resolve(
        &self,
        installed: &Map<String, Value>,
        overrides: &Map<String, Value>,
    ) -> Option<Value> {
        let stored = installed.get(self.name()).cloned();
        if self.always_enabled() {
            let mut state = stored.unwrap_or_else(|| self.default_state());
            state["enabled"] = json!(true);
            state["disabledSkillIds"] = json!([]);
            state["disabledMcpServerNames"] = json!([]);
            return Some(state);
        }
        let mut state = stored.or_else(|| self.built_in_tool().then(|| self.default_state()))?;
        if let Some(enabled) = overrides.get(self.name()) {
            state["enabled"] = enabled.clone();
        }
        Some(state)
    }

    /// Records the package with its default switches unless it already is.
    pub(super) fn install(&self, installed: &mut Map<String, Value>) {
        installed
            .entry(self.name().to_owned())
            .or_insert_with(|| self.default_state());
    }

    pub(super) fn set_enabled(&self, installed: &mut Map<String, Value>, enabled: bool) {
        if self.always_enabled() {
            return;
        }
        if enabled {
            self.install(installed);
        }
        let Some(mut state) = self.resolve(installed, &Map::new()) else {
            return;
        };
        if state["enabled"] != enabled {
            state["enabled"] = json!(enabled);
            installed.insert(self.name().to_owned(), state);
        }
    }

    pub(super) fn set_contribution(
        &self,
        installed: &mut Map<String, Value>,
        field: &str,
        id: &str,
        enabled: bool,
    ) -> Result<(), String> {
        let mut state = self.resolve(installed, &Map::new()).ok_or_else(|| {
            "Activate the plugin before configuring its contributions.".to_owned()
        })?;
        if self.always_enabled() && !enabled {
            return Ok(());
        }
        let mut disabled = state[field].as_array().cloned().unwrap_or_default();
        if disabled.iter().any(|entry| entry == id) != enabled {
            return Ok(());
        }
        if enabled {
            disabled.retain(|entry| entry != id);
        } else {
            disabled.push(json!(id));
        }
        state[field] = Value::Array(disabled);
        installed.insert(self.name().to_owned(), state);
        Ok(())
    }

    /// What the package contributes, with names of secrets and never values.
    pub(super) fn contents(&self) -> Value {
        let plugin = self.0;
        let extension = self.extension();
        let names = |value: &Value| {
            value
                .as_object()
                .map(|map| map.keys().cloned().collect::<Vec<_>>())
                .unwrap_or_default()
        };
        let servers: Vec<Value> = self
            .items("mcpServers")
            .map(|server| {
                let entry = &server["entry"];
                let mut view = json!({ "name": server["name"], "transport": entry["type"] });
                if entry["type"] == "stdio" {
                    view["environmentNames"] = json!(names(&entry["env"]));
                } else {
                    let headers = names(&entry["headers"]);
                    view["oauthAvailable"] = json!(
                        !headers
                            .iter()
                            .any(|header| header.eq_ignore_ascii_case("authorization"))
                    );
                    view["headerNames"] = json!(headers);
                }
                view
            })
            .collect();
        let title = if extension["title"].is_null() {
            &plugin["name"]
        } else {
            &extension["title"]
        };
        json!({
            "name": plugin["name"],
            "title": title,
            "description": plugin["manifest"]["description"].as_str().unwrap_or(""),
            "version": plugin["manifest"]["version"],
            "source": plugin["source"],
            "defaultEnabled": extension["defaultEnabled"],
            "skills": self.items("skills").map(|skill| &skill["folder"]).collect::<Vec<_>>(),
            "mcpServers": servers,
            "builtInMcpServers": extension["builtInMcpServerIds"],
            "diagnostics": self
                .items("diagnostics")
                .map(|item| json!({ "code": item["code"], "severity": item["severity"] }))
                .collect::<Vec<_>>(),
        })
    }

    pub(super) fn describe(
        &self,
        installed: &Map<String, Value>,
        overrides: &Map<String, Value>,
        location: Option<&Value>,
    ) -> Value {
        let supported = self.supported(location);
        let state = self.resolve(installed, &Map::new());
        let effective = self
            .resolve(installed, overrides)
            .is_some_and(|state| state["enabled"] == true);
        let field = |key: &str, fallback: Value| {
            state
                .as_ref()
                .and_then(|state| state.get(key))
                .cloned()
                .unwrap_or(fallback)
        };
        let mut view = self.contents();
        view["supported"] = json!(supported);
        view["installed"] = json!(state.is_some());
        view["enabled"] = field("enabled", json!(false));
        view["effectiveEnabled"] = json!(supported && effective);
        view["canDisable"] = json!(!self.always_enabled());
        view["disabledSkills"] = field("disabledSkillIds", json!([]));
        view["disabledMcpServers"] = field("disabledMcpServerNames", json!([]));
        view
    }
}
