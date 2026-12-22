//! Tools for the plugin marketplace, through the supervisor's catalog.

use std::path::Path;

use serde_json::{Map, Value, json};

use super::{MAX_QUERY, Plugin, plugin_name};
use crate::app_controls::arg_values::{choice, only, opt_int, opt_str};
use crate::app_controls::{AppControlsMcpServer, ToolSpec, req_str, tool};

const DEFAULT_LIMIT: u64 = 40;
const MAX_LIMIT: u64 = 100;
const MAX_ENTRY_DESCRIPTION: usize = 1000;

pub(super) fn specs() -> [ToolSpec; 5] {
    let text = json!({ "type": "string", "minLength": 1 });
    let object = |required: &[&str], properties: Value| {
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": required,
            "properties": properties,
        })
    };
    let package = json!({ "catalogId": text, "entryName": text });
    let mut install = package.clone();
    install["action"] =
        json!({ "type": "string", "enum": ["install", "update"], "default": "install" });
    install["reviewDigest"] = json!({ "type": "string", "pattern": "^[a-f0-9]{64}$" });
    [
        tool(
            "list_plugin_catalogs",
            "plugins",
            "Browse or search Poracode's plugin marketplace across configured catalogs, including recommended sources. Pass query to search package names, descriptions and categories, or catalogId to browse one catalog. Search covers downloaded snapshots. If unrefreshedCatalogIds is nonempty, use manage_plugin_catalog with action refresh for those catalogs before reporting that a package is missing.",
            true,
            false,
            object(
                &[],
                json!({
                    "catalogId": text,
                    "query": { "type": "string", "minLength": 1, "maxLength": MAX_QUERY },
                    "offset": { "type": "integer", "minimum": 0, "default": 0 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": MAX_LIMIT, "default": DEFAULT_LIMIT },
                }),
            ),
        ),
        tool(
            "manage_plugin_catalog",
            "plugins",
            "Add, refresh, or remove one plugin marketplace source on this host. For add pass repository (public HTTPS Git URL with optional ref) or localPath (absolute catalog directory). For refresh or remove pass catalogId from list_plugin_catalogs. Removing a source leaves its installed packages in place. Mutations require user authorization.",
            false,
            false,
            object(
                &["action"],
                json!({
                    "action": { "type": "string", "enum": ["add", "refresh", "remove"] },
                    "catalogId": text,
                    "repository": { "type": "string", "minLength": 1, "maxLength": 4096 },
                    "ref": { "type": "string", "minLength": 1, "maxLength": 1024 },
                    "localPath": { "type": "string", "minLength": 1, "maxLength": 4096 },
                }),
            ),
        ),
        tool(
            "inspect_plugin_package",
            "plugins",
            "Inspect one marketplace package by catalogId and entryName. Returns compatibility, contributed skills and MCP server metadata, and the exact reviewDigest needed to install or update. Inspection does not activate or run the package.",
            false,
            false,
            object(&["catalogId", "entryName"], package),
        ),
        tool(
            "install_plugin",
            "plugins",
            "Install or update the exact marketplace package previously reviewed using inspect_plugin_package. Pass action update for an installed package. Show the user the package source and its skills and MCP servers before installing or updating, and proceed only with their explicit authorization. New installs use the package's default activation state. Existing threads pick up package changes on the next launch.",
            false,
            false,
            object(&["catalogId", "entryName", "reviewDigest"], install),
        ),
        tool(
            "remove_plugin_package",
            "plugins",
            "Uninstall a catalog-managed plugin by name, removing its package files, saved activation settings and service accounts. Requires explicit user authorization. Use configure_plugin to disable a plugin and keep its files.",
            false,
            false,
            object(&["pluginName"], json!({ "pluginName": text })),
        ),
    ]
}

/// A repository URL only when it is public: stored sources could predate that
/// rule and carry credentials.
fn public_repository(value: &str) -> Result<String, String> {
    url::Url::parse(value)
        .ok()
        .filter(|url| {
            url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
        })
        .map(String::from)
        .ok_or_else(|| {
            "Plugin repositories require an HTTPS URL without credentials, query, or fragment."
                .to_owned()
        })
}

fn source_view(source: &Value) -> Value {
    if source["type"] == "local" {
        return source.clone();
    }
    let mut view = source.clone();
    match source["url"].as_str().map(public_repository) {
        Some(Ok(url)) => view["url"] = json!(url),
        _ => view = json!({ "type": source["type"] }),
    }
    view
}

fn list<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value[key].as_array().into_iter().flatten()
}

fn summary<'a>(result: &Value, catalogs: impl Iterator<Item = &'a Value>) -> Value {
    let catalogs: Vec<Value> = catalogs
        .map(|catalog| {
            json!({
                "id": catalog["id"],
                "name": catalog["name"],
                "source": source_view(&catalog["source"]),
                "revision": catalog["revision"],
                "refreshedAt": catalog["refreshedAt"],
                "entryCount": list(catalog, "entries").count(),
            })
        })
        .collect();
    let installations: Vec<Value> = list(result, "installations")
        .map(|installation| {
            let mut view = Map::new();
            for key in [
                "pluginName",
                "catalogId",
                "catalogName",
                "entryName",
                "revision",
                "digest",
                "installedAt",
            ] {
                view.insert(key.to_owned(), installation[key].clone());
            }
            Value::Object(view)
        })
        .collect();
    json!({ "catalogs": catalogs, "installations": installations })
}

/// The inspected package of a catalog reply.
fn inspection<'a>(result: &'a Value, entry_name: &str) -> Result<&'a Value, String> {
    let inspection = &result["inspection"];
    if inspection["plugin"]["name"] != entry_name {
        return Err("The supervisor did not return the requested plugin package.".to_owned());
    }
    Ok(inspection)
}

fn package_view(inspection: &Value) -> Value {
    let plugin = Plugin(&inspection["plugin"]);
    let mut view = plugin.contents();
    view["supported"] = json!(plugin.supported(None));
    view["revision"] = inspection["revision"].clone();
    view["reviewDigest"] = inspection["digest"].clone();
    view
}

impl AppControlsMcpServer {
    fn plugin_catalog(&self, payload: Value) -> Result<Value, String> {
        self.call_supervisor("pluginCatalog", payload)
    }

    pub(super) fn list_plugin_catalogs(&self, args: &Value) -> Result<Value, String> {
        only(args, &["catalogId", "query", "offset", "limit"])?;
        let catalog_id = opt_str(args, "catalogId")?;
        let query = opt_str(args, "query")?.map(|query| query.trim().to_lowercase());
        if query
            .as_ref()
            .is_some_and(|query| query.is_empty() || query.chars().count() > MAX_QUERY)
        {
            return Err(format!("query must be 1 to {MAX_QUERY} characters."));
        }
        let offset = opt_int(args, "offset", 0, u64::MAX)?.unwrap_or(0);
        let limit = opt_int(args, "limit", 1, MAX_LIMIT)?.unwrap_or(DEFAULT_LIMIT);
        let result = self.plugin_catalog(json!({ "action": "list" }))?;
        let catalogs: Vec<&Value> = list(&result, "catalogs")
            .filter(|catalog| catalog_id.is_none_or(|id| catalog["id"] == id))
            .collect();
        if catalog_id.is_some() && catalogs.is_empty() {
            return Err("Catalog not found. Call list_plugin_catalogs for IDs.".to_owned());
        }
        let mut matches = Vec::new();
        for catalog in &catalogs {
            for entry in list(catalog, "entries") {
                let found = query.as_ref().is_none_or(|query| {
                    ["name", "description", "category"]
                        .iter()
                        .filter_map(|key| entry[*key].as_str())
                        .any(|value| value.to_lowercase().contains(query))
                });
                if !found {
                    continue;
                }
                let description: String = entry["description"]
                    .as_str()
                    .unwrap_or("")
                    .chars()
                    .take(MAX_ENTRY_DESCRIPTION)
                    .collect();
                let mut view = json!({
                    "catalogId": catalog["id"],
                    "catalogName": catalog["name"],
                    "entryName": entry["name"],
                    "description": description,
                    "version": entry["version"],
                });
                for key in ["category", "unavailable"] {
                    if let Some(value) = entry.get(key) {
                        view[key] = value.clone();
                    }
                }
                matches.push(view);
            }
        }
        let total = matches.len();
        let start = usize::try_from(offset).unwrap_or(total).min(total);
        let end = start
            .saturating_add(usize::try_from(limit).unwrap_or(total))
            .min(total);
        let mut view = summary(&result, catalogs.iter().copied());
        view["unrefreshedCatalogIds"] = catalogs
            .iter()
            .filter(|catalog| catalog["refreshedAt"] == 0)
            .map(|catalog| catalog["id"].clone())
            .collect();
        view["entries"] = matches.drain(start..end).collect();
        view["total"] = json!(total);
        view["nextOffset"] = json!((end < total).then_some(end));
        Ok(view)
    }

    pub(super) fn manage_plugin_catalog(&self, args: &Value) -> Result<Value, String> {
        only(
            args,
            &["action", "catalogId", "repository", "ref", "localPath"],
        )?;
        let action = choice(args, "action", &["add", "refresh", "remove"])?;
        let catalog_id = opt_str(args, "catalogId")?;
        let repository = opt_str(args, "repository")?;
        let reference = opt_str(args, "ref")?;
        let local = opt_str(args, "localPath")?;
        let too_long = |value: Option<&str>, max: usize| value.is_some_and(|v| v.len() > max);
        if too_long(repository, 4096) || too_long(local, 4096) || too_long(reference, 1024) {
            return Err("The catalog source is too long.".to_owned());
        }
        let payload = if action == "add" {
            if catalog_id.is_some()
                || repository.is_some() == local.is_some()
                || (reference.is_some() && repository.is_none())
            {
                return Err(
                    "For add, pass exactly one of repository or localPath. ref applies to repository."
                        .to_owned(),
                );
            }
            let source = match (repository, local) {
                (Some(repository), _) => {
                    let mut source =
                        json!({ "type": "git", "url": public_repository(repository)? });
                    if let Some(reference) = reference {
                        source["ref"] = json!(reference);
                    }
                    source
                }
                (None, local) => {
                    let path = local.unwrap_or_default();
                    if !Path::new(path).is_absolute() {
                        return Err("localPath must be absolute on the host.".to_owned());
                    }
                    json!({ "type": "local", "path": path })
                }
            };
            json!({ "action": "add", "source": source })
        } else {
            let Some(catalog_id) = catalog_id
                .filter(|_| repository.is_none() && local.is_none() && reference.is_none())
            else {
                return Err(
                    "For refresh or remove, pass only the catalogId from list_plugin_catalogs."
                        .to_owned(),
                );
            };
            let action = if action == "refresh" {
                "refresh"
            } else {
                "remove-source"
            };
            json!({ "action": action, "catalogId": catalog_id })
        };
        let result = self.plugin_catalog(payload)?;
        Ok(summary(&result, list(&result, "catalogs")))
    }

    pub(super) fn inspect_plugin_package(&self, args: &Value) -> Result<Value, String> {
        only(args, &["catalogId", "entryName"])?;
        let catalog_id = req_str(args, "catalogId")?;
        let entry_name = plugin_name(args, "entryName")?;
        let result = self.plugin_catalog(
            json!({ "action": "inspect", "catalogId": catalog_id, "entryName": entry_name }),
        )?;
        let mut view = json!({
            "catalogId": catalog_id,
            "entryName": entry_name,
            "package": package_view(inspection(&result, entry_name)?),
        });
        if let Some(catalog) = list(&result, "catalogs").find(|c| c["id"] == catalog_id) {
            view["catalogName"] = catalog["name"].clone();
            view["source"] = source_view(&catalog["source"]);
        }
        Ok(view)
    }

    pub(super) fn install_plugin(&self, args: &Value) -> Result<Value, String> {
        only(args, &["catalogId", "entryName", "action", "reviewDigest"])?;
        let catalog_id = req_str(args, "catalogId")?;
        let entry_name = plugin_name(args, "entryName")?;
        let digest = req_str(args, "reviewDigest")?;
        let action = if args["action"].is_null() {
            "install"
        } else {
            choice(args, "action", &["install", "update"])?
        };
        let before = self.plugin_catalog(
            json!({ "action": "inspect", "catalogId": catalog_id, "entryName": entry_name }),
        )?;
        let reviewed = inspection(&before, entry_name)?;
        if reviewed["digest"] != digest {
            return Err(
                "Package contents changed after review. Call inspect_plugin_package again."
                    .to_owned(),
            );
        }
        let plugin = Plugin(&reviewed["plugin"]);
        if !plugin.supported(None) {
            return Err("This plugin package does not support the host OS.".to_owned());
        }
        let result = self.plugin_catalog(json!({
            "action": action, "catalogId": catalog_id, "entryName": entry_name,
            "reviewDigest": digest,
        }))?;
        let confirmed = list(&result, "installations").any(|receipt| {
            receipt["pluginName"] == entry_name
                && receipt["entryName"] == entry_name
                && receipt["catalogId"] == catalog_id
                && receipt["digest"] == digest
        });
        if !confirmed {
            return Err(
                "The supervisor did not confirm the reviewed installation. Check list_plugin_catalogs before retrying."
                    .to_owned(),
            );
        }
        let saved = self.edit_installed_plugins(|installed| {
            if action == "install" {
                plugin.install(installed);
            } else if let Some(state) = installed.get_mut(entry_name) {
                state["version"] = json!(
                    reviewed["plugin"]["manifest"]["version"]
                        .as_str()
                        .unwrap_or("0.0.0")
                );
            }
            Ok(())
        });
        let mut view = json!({
            "action": action,
            "catalogId": catalog_id,
            "entryName": entry_name,
            "package": package_view(reviewed),
            "settingsSaved": saved.is_ok(),
        });
        if let Err(error) = saved {
            eprintln!("[hostd] plugin activation was not saved: {error}");
            view["warning"] = json!(
                "The package was written, but activation settings could not be saved. Check list_plugins and use configure_plugin to set activation if needed."
            );
        }
        Ok(view)
    }

    pub(super) fn remove_plugin_package(&self, args: &Value) -> Result<Value, String> {
        only(args, &["pluginName"])?;
        let name = plugin_name(args, "pluginName")?;
        self.plugin_catalog(json!({ "action": "remove-package", "pluginName": name }))?;
        let saved = self.edit_installed_plugins(|installed| {
            installed.remove(name);
            Ok(())
        });
        let mut view = json!({
            "removed": true,
            "pluginName": name,
            "settingsSaved": saved.is_ok(),
        });
        if let Err(error) = saved {
            eprintln!("[hostd] plugin activation was not cleared: {error}");
            view["warning"] =
                json!("The package was removed, but its activation settings could not be cleared.");
        }
        Ok(view)
    }
}
