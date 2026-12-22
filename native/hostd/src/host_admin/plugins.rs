//! Plugin inventory and plugin catalogs.

use super::*;

impl HostAdminService {
    pub(super) fn handle_plugins_list(&self, refresh: bool) -> Result<Value, String> {
        let settings = self.read_settings_map()?;
        let method = if refresh {
            "refreshPlugins"
        } else {
            "listPlugins"
        };
        let response = self.call_bridge(method, json!({}))?;
        let plugins = response
            .get("plugins")
            .and_then(Value::as_array)
            .ok_or_else(|| "Invalid plugin inventory.".to_owned())?;
        Ok(json!({
            "formatVersion": HOST_ADMIN_INVENTORY_FORMAT_VERSION,
            "scope": "global",
            "plugins": summarize_plugin_inventory(plugins, &settings),
        }))
    }

    pub(super) fn handle_plugin_catalog(
        &self,
        action: &str,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let authority = self.require_settings()?;
        if matches!(
            action,
            "catalogs-list"
                | "catalogs-add"
                | "catalogs-inspect"
                | "catalogs-refresh"
                | "catalogs-remove"
                | "package-inspect"
        ) {
            let payload = match action {
                "catalogs-list" => json!({"action":"list"}),
                "catalogs-add" => {
                    let source = command
                        .get("source")
                        .and_then(Value::as_object)
                        .ok_or_else(|| "Missing catalog source.".to_owned())?;
                    validate_catalog_source(source)?;
                    json!({"action":"add", "source":source})
                }
                "catalogs-inspect" | "catalogs-refresh" | "catalogs-remove" => {
                    let id = req_nonempty_str(command, "catalogId", 64)?;
                    validate_uuid(id, "catalogId")?;
                    json!({"action": match action {
                        "catalogs-refresh" => "refresh",
                        "catalogs-remove" => "remove-source",
                        _ => "list",
                    }, "catalogId":id})
                }
                _ => {
                    let id = req_nonempty_str(command, "catalogId", 64)?;
                    validate_uuid(id, "catalogId")?;
                    let name = req_nonempty_str(command, "entryName", 200)?;
                    json!({"action":"inspect", "catalogId":id, "entryName":name})
                }
            };
            is_active()?;
            let result = self.call_bridge("pluginCatalog", payload)?;
            if action == "catalogs-inspect"
                && !result["catalogs"].as_array().is_some_and(|items| {
                    items.iter().any(|item| item["id"] == command["catalogId"])
                })
            {
                return Err("Plugin catalog was not found.".to_owned());
            }
            let settings = self.read_settings_map()?;
            return Ok(native_catalog_result(
                Value::Object(command.clone()),
                &result,
                &settings,
            ));
        }
        match action {
            "package-install" | "package-update" => {
                let catalog_id = req_nonempty_str(command, "catalogId", 64)?;
                validate_uuid(catalog_id, "catalogId")?;
                let entry_name = req_nonempty_str(command, "entryName", 200)?;
                let review_digest = req_sha256_hex(command, "reviewDigest")?;
                let inspection = self.call_bridge(
                    "pluginCatalog",
                    json!({"action":"inspect", "catalogId":catalog_id, "entryName":entry_name}),
                )?;
                let plugin = &inspection["inspection"]["plugin"];
                if plugin["name"].as_str() != Some(entry_name)
                    || inspection["inspection"]["digest"].as_str() != Some(review_digest.as_str())
                {
                    return Err(
                        "Catalog package changed since inspection. Run package inspect again."
                            .to_owned(),
                    );
                }
                let initial_state = catalog_install_state(plugin)?;
                is_active()?;
                let mut result = self.call_bridge(
                    "pluginCatalog",
                    json!({
                        "action": if action == "package-install" { "install" } else { "update" },
                        "catalogId":catalog_id, "entryName":entry_name, "reviewDigest":review_digest,
                    }),
                )?;
                if !result["installations"].as_array().is_some_and(|items| {
                    items.iter().any(|item| {
                        item["pluginName"].as_str() == Some(entry_name)
                            && item["catalogId"].as_str() == Some(catalog_id)
                            && item["entryName"].as_str() == Some(entry_name)
                            && item["digest"].as_str() == Some(review_digest.as_str())
                    })
                }) {
                    return Err("The supervisor did not confirm the reviewed package; inspect plugins list before retrying.".to_owned());
                }
                if action == "package-install" {
                    self.edit_settings_field("installedPlugins", is_active, |current| {
                        let mut installed = current.as_object().cloned().unwrap_or_default();
                        installed.entry(entry_name.to_owned()).or_insert(Value::Object(initial_state.clone()));
                        Ok(Value::Object(installed))
                    }).map_err(|err| format!("Package files were installed, but activation policy was not saved: {err}"))?;
                }
                // The receipt above carries the reviewed digest, so the review
                // describes the installed package. The CLI requires it back.
                result["inspection"] = inspection["inspection"].clone();
                let settings = self.read_settings_map()?;
                Ok(native_catalog_result(
                    Value::Object(command.clone()),
                    &result,
                    &settings,
                ))
            }
            "package-remove" => {
                let plugin_name = req_nonempty_str(command, "pluginName", 200)?;
                is_active()?;
                let result = self.call_bridge(
                    "pluginCatalog",
                    json!({"action":"remove-package", "pluginName":plugin_name}),
                )?;
                self.edit_settings_field("installedPlugins", is_active, |current| {
                    let mut installed = current.as_object().cloned().unwrap_or_default();
                    installed.remove(plugin_name);
                    Ok(Value::Object(installed))
                })
                .map_err(|err| {
                    format!(
                        "Package files were removed, but activation policy was not cleared: {err}"
                    )
                })?;
                let settings = self.read_settings_map()?;
                Ok(native_catalog_result(
                    Value::Object(command.clone()),
                    &result,
                    &settings,
                ))
            }
            "plugin-enabled" => {
                let plugin_name = req_nonempty_str(command, "pluginName", 200)?;
                let enabled = command
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "Missing enabled boolean.".to_owned())?;
                let inventory = self.call_bridge("listPlugins", json!({}))?;
                let plugins = inventory["plugins"]
                    .as_array()
                    .ok_or_else(|| "Invalid plugin inventory.".to_owned())?;
                let plugin = plugins
                    .iter()
                    .find(|plugin| plugin["name"].as_str() == Some(plugin_name))
                    .ok_or_else(|| "Plugin not found. Run plugins list.".to_owned())?;
                let catalog = self.call_bridge("pluginCatalog", json!({"action":"list"}))?;
                let snap = authority.read_full().map_err(|e| e.to_string())?;
                let mut installed_map = snap
                    .settings
                    .get("installedPlugins")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                let mut entry =
                    plugin_enable_state(plugin, installed_map.get(plugin_name), enabled)?;
                entry.insert("enabled".to_owned(), json!(enabled));
                installed_map.insert(plugin_name.to_owned(), Value::Object(entry));

                let mut patch = Map::new();
                patch.insert("installedPlugins".to_owned(), Value::Object(installed_map));
                is_active()?;
                self.patch_settings(patch, snap.sequence)?;
                let next_settings = self.read_settings_map()?;
                let mut result =
                    native_catalog_result(Value::Object(command.clone()), &catalog, &next_settings);
                result["pluginState"] = json!({"pluginName":plugin_name, "enabled":enabled});
                Ok(result)
            }
            other => Err(format!("Unsupported catalog action '{other}'.")),
        }
    }
}

pub(super) fn native_catalog_result(
    command: Value,
    result: &Value,
    settings: &Map<String, Value>,
) -> Value {
    let catalogs: Vec<_> = result["catalogs"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|catalog| {
            let entries = catalog["entries"].as_array().cloned().unwrap_or_default();
            let mut public = json!({
                "id":catalog["id"], "name":catalog["name"], "source":catalog["source"],
                "revision":catalog["revision"], "refreshedAt":catalog["refreshedAt"],
                "entryCount":entries.len(),
            });
            if command["action"] == "catalogs-inspect" && command["catalogId"] == catalog["id"] {
                public["entries"] = json!(
                    entries
                        .iter()
                        .map(|entry| json!({
                            "name":entry["name"], "description":entry["description"],
                            "version":entry["version"], "unavailable":entry["unavailable"],
                        }))
                        .collect::<Vec<_>>()
                );
            }
            public
        })
        .collect();
    let installations: Vec<_> = result["installations"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|item| {
            let enabled = settings
                .get("installedPlugins")
                .and_then(|plugins| plugins.get(item["pluginName"].as_str()?))
                .and_then(|state| state.get("enabled"));
            json!({
                "pluginName":item["pluginName"], "catalogId":item["catalogId"],
                "catalogName":item["catalogName"], "entryName":item["entryName"],
                "revision":item["revision"], "digest":item["digest"],
                "installedAt":item["installedAt"], "enabled":enabled,
            })
        })
        .collect();
    let mut output = json!({
        "formatVersion":HOST_ADMIN_CATALOG_FORMAT_VERSION, "scope":"global",
        "command":command, "catalogs":catalogs, "installations":installations,
    });
    if let Some(inspection) = result.get("inspection") {
        let plugin = &inspection["plugin"];
        let platforms = &plugin["poracode"]["platforms"];
        let platform = match std::env::consts::OS {
            "windows" => "win32",
            "macos" => "darwin",
            os => os,
        };
        let servers: Vec<_> = plugin["mcpServers"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|server| {
                let entry = &server["entry"];
                let transport = match entry["type"].as_str() {
                    Some("http") => "streamable-http",
                    Some(value) => value,
                    None => "stdio",
                };
                let keys = |field: &str| {
                    entry[field]
                        .as_object()
                        .map(|map| map.keys().cloned().collect::<Vec<_>>())
                        .unwrap_or_default()
                };
                json!({"name":server["name"], "transport":transport,
                "environmentNames":keys("env"), "headerNames":keys("headers")})
            })
            .collect();
        let skills: Vec<_> = plugin["skills"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|skill| skill["folder"].as_str())
            .collect();
        let diagnostics: Vec<_> = plugin["diagnostics"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|item| matches!(item["severity"].as_str(), Some("error" | "warning")))
            .map(|item| json!({"severity":item["severity"], "code":item["code"]}))
            .collect();
        output["inspection"] = json!({
            "catalogId":output["command"]["catalogId"], "entryName":output["command"]["entryName"],
            "digest":inspection["digest"], "revision":inspection["revision"],
            "name":plugin["name"], "version":plugin["manifest"]["version"],
            "hostSupported":platforms.is_null() || platforms.as_array().is_some_and(|values|
                values.iter().any(|value| value.as_str() == Some(platform))),
            // The manifest schema enables a plugin that does not say.
            "defaultEnabled":plugin["poracode"]["defaultEnabled"].as_bool().unwrap_or(true),
            "skills":skills, "mcpServers":servers, "diagnostics":diagnostics,
        });
    }
    output
}

pub(super) fn catalog_install_state(plugin: &Value) -> Result<Map<String, Value>, String> {
    let mut state = plugin_enable_state(plugin, None, true)?;
    state.insert("enabled".to_owned(), json!(false));
    Ok(state)
}

pub(super) fn plugin_enable_state(
    plugin: &Value,
    stored: Option<&Value>,
    enabled: bool,
) -> Result<Map<String, Value>, String> {
    let source = plugin["source"].as_str().unwrap_or_default();
    if !matches!(source, "bundled" | "user") {
        return Err("Plugin is outside the global inventory.".to_owned());
    }
    let extension = &plugin["poracode"];
    if !enabled && source == "bundled" && extension["alwaysEnabled"] == true {
        return Err("This bundled plugin is always enabled and cannot be disabled.".to_owned());
    }
    let platform = match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        os => os,
    };
    if enabled
        && !extension["platforms"].is_null()
        && !extension["platforms"].as_array().is_some_and(|platforms| {
            platforms
                .iter()
                .any(|value| value.as_str() == Some(platform))
        })
    {
        return Err("This plugin does not support the selected host OS.".to_owned());
    }
    if let Some(state) = stored {
        return state
            .as_object()
            .cloned()
            .ok_or_else(|| "Invalid saved plugin state.".to_owned());
    }
    Ok(json!({
        "version": plugin["manifest"]["version"].as_str().unwrap_or("0.0.0"),
        "enabled": extension["defaultEnabled"].as_bool().unwrap_or(true),
        "disabledSkillIds": [],
        "disabledMcpServerNames": [],
    })
    .as_object()
    .cloned()
    .unwrap_or_default())
}

pub(super) fn summarize_plugin_inventory(
    plugins: &[Value],
    settings: &Map<String, Value>,
) -> Vec<Value> {
    let installed_map = settings.get("installedPlugins").and_then(Value::as_object);
    let mut out = Vec::new();
    for p in plugins {
        let Some(name) = p.get("name").and_then(Value::as_str) else {
            continue;
        };
        let extension = &p["poracode"];
        let bundled = p["source"] == "bundled";
        let always = bundled && extension["alwaysEnabled"] == true;
        let built_in = bundled
            && extension["builtInMcpServerIds"]
                .as_array()
                .is_some_and(|ids| !ids.is_empty())
            && p["mcpServers"].as_array().is_none_or(Vec::is_empty);
        let stored = installed_map.and_then(|map| map.get(name));
        let installed = always || built_in || stored.is_some();
        let enabled = always
            || stored
                .and_then(|state| state.get("enabled"))
                .and_then(Value::as_bool)
                .unwrap_or(built_in && extension["defaultEnabled"] != false);
        let platform = match std::env::consts::OS {
            "windows" => "win32",
            "macos" => "darwin",
            os => os,
        };
        let supported = extension["platforms"].is_null()
            || extension["platforms"]
                .as_array()
                .is_some_and(|values| values.iter().any(|value| value.as_str() == Some(platform)));
        let skills = p["skills"].as_array().map_or(0, Vec::len);
        let servers: Vec<_> = p["mcpServers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|server| server["name"].as_str())
            .collect();
        let diagnostics = p["diagnostics"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        out.push(json!({
            "name": name,
            "version": p["manifest"]["version"],
            "source": p["source"],
            "installed": installed,
            "enabled": enabled,
            "hostSupported": supported,
            "skillCount": skills,
            "mcpServerNames": servers,
            "errorCount": diagnostics.iter().filter(|item| item["severity"] == "error").count(),
            "warningCount": diagnostics.iter().filter(|item| item["severity"] == "warning").count(),
        }));
    }
    out
}

pub(super) fn validate_catalog_source(source: &Map<String, Value>) -> Result<(), String> {
    let kind = req_nonempty_str(source, "type", 32)?;
    match kind {
        "local" => {
            if !Path::new(req_nonempty_str(source, "path", 4096)?).is_absolute() {
                return Err("A local catalog requires an absolute host path.".to_owned());
            }
            Ok(())
        }
        "git" => {
            let url = req_nonempty_str(source, "url", 4096)?;
            if !url.starts_with("https://")
                || url.contains('?')
                || url.contains('#')
                || url.split('/').nth(2).is_some_and(|host| host.contains('@'))
            {
                return Err(
                    "Catalog repositories require credential-free HTTPS without query or fragment."
                        .to_owned(),
                );
            }
            Ok(())
        }
        other => Err(format!("Unsupported catalog source type '{other}'.")),
    }
}
