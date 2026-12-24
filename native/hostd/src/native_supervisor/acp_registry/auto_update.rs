//! Listing the registry keeps installed generic agents on the listed version and
//! their icons local. A first-class agent updates through its provider card.

use std::fs;

use serde_json::{Map, Value, json};

use super::{
    AGENT_DETECTION_SPECS, AcpRegistryContext, apply_npx_args_override, cache_acp_registry_icon,
    cache_path, commit_settings_with_retry, fetch_registry, icons_dir, install_from, list_registry,
};
use crate::settings_authority::read_compat_shared_object;

/// An install the listing changed.
pub(crate) struct Updated {
    pub(crate) kind: String,
    /// `None` for the native install.
    pub(crate) distro: Option<String>,
}

/// The registry listing, after updating what it shows to be behind. Only a
/// freshly fetched manifest drives updates. Failures leave the install as it was.
pub(crate) fn list_and_update(
    ctx: &AcpRegistryContext<'_>,
    wsl_distros: &[String],
) -> Result<(Value, Vec<Updated>), String> {
    let Some(manifest) = fetch_registry(ctx, &cache_path(ctx.base_dir)) else {
        return Ok((list_registry(ctx)?, Vec::new()));
    };
    if let Err(error) = backfill_icons(ctx, &manifest) {
        eprintln!("[acp] registry icons were not cached: {error}");
    }
    let updated = update_installed(ctx, &manifest, wsl_distros);
    Ok((manifest, updated))
}

fn listed<'a>(manifest: &'a Value, id: &str) -> Option<&'a Value> {
    manifest["agents"]
        .as_array()?
        .iter()
        .find(|agent| agent["id"] == id)
}

/// Each install of a record: `(distro, version)`.
fn installations(record: &Value) -> Vec<(Option<String>, Option<&str>)> {
    let Some(installations) = record["installations"].as_object() else {
        return vec![(None, record["version"].as_str())];
    };
    let native = installations
        .get("native")
        .map(|native| (None, native["version"].as_str()));
    let wsl = installations
        .get("wsl")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .map(|(distro, install)| (Some(distro.clone()), install["version"].as_str()));
    native.into_iter().chain(wsl).collect()
}

/// Whether a configured launch still carries arguments the app now rewrites.
fn has_outdated_args(id: &str, instance: &Value) -> bool {
    if instance["driver"] != "acp-generic" {
        return false;
    }
    let args: Vec<String> = instance["config"]["args"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|arg| arg.as_str().map(str::to_owned))
        .collect();
    apply_npx_args_override(id, args.clone()) != args
}

fn update_installed(
    ctx: &AcpRegistryContext<'_>,
    manifest: &Value,
    wsl_distros: &[String],
) -> Vec<Updated> {
    let Ok((settings, _)) = read_compat_shared_object(ctx.settings, Some(ctx.db)) else {
        return Vec::new();
    };
    let mut updated = Vec::new();
    for (id, record) in settings["acpRegistryInstalledAgents"]
        .as_object()
        .into_iter()
        .flatten()
    {
        let first_class = record["installKind"] == "first-class"
            || AGENT_DETECTION_SPECS
                .iter()
                .any(|spec| spec.first_class_acp_registry_id == Some(id.as_str()));
        let Some(version) = listed(manifest, id).and_then(|agent| agent["version"].as_str()) else {
            continue;
        };
        if first_class {
            continue;
        }
        let outdated_args = has_outdated_args(id, &settings["agentInstances"][id.as_str()]);
        for (distro, installed) in installations(record) {
            let reachable = distro
                .as_ref()
                .is_none_or(|distro| wsl_distros.contains(distro));
            if !reachable || (installed == Some(version) && !outdated_args) {
                continue;
            }
            let target = distro.as_ref().map_or_else(
                || json!({ "kind": "native" }),
                |distro| json!({ "kind": "wsl", "distro": distro }),
            );
            // A removal made while this runs must win.
            let params = json!({
                "agentId": id, "target": target, "respectAutoInstallOptOut": true
            });
            match install_from(ctx, &params, manifest) {
                Ok(_) => updated.push(Updated {
                    kind: format!("acp-generic:{id}"),
                    distro,
                }),
                Err(error) => eprintln!("[acp] {id} was not updated: {error}"),
            }
        }
    }
    updated
}

/// Point installed records and instances at a local copy of the listed icon.
fn backfill_icons(ctx: &AcpRegistryContext<'_>, manifest: &Value) -> Result<(), String> {
    let (settings, _) = read_compat_shared_object(ctx.settings, Some(ctx.db))?;
    let installed = settings["acpRegistryInstalledAgents"].as_object();
    let generic = settings["agentInstances"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, instance)| instance["driver"] == "acp-generic");
    let mut icons = Map::new();
    let ids = installed
        .into_iter()
        .flatten()
        .map(|(id, _)| id)
        .chain(generic.map(|(id, _)| id));
    for id in ids {
        if !icons.contains_key(id)
            && let Some(url) = listed(manifest, id).and_then(|agent| agent["icon"].as_str())
        {
            fs::create_dir_all(icons_dir(ctx.base_dir)).map_err(|error| error.to_string())?;
            let icon = cache_acp_registry_icon(ctx.http_agent, url, id, &icons_dir(ctx.base_dir));
            icons.insert(id.clone(), json!(icon));
        }
    }
    let stale = |key: &str, wanted: &dyn Fn(&Value) -> bool| {
        icons.iter().any(|(id, icon)| {
            let entry = &settings[key][id.as_str()];
            entry.is_object() && wanted(entry) && entry["icon"] != *icon
        })
    };
    let generic_only = |entry: &Value| entry["driver"] == "acp-generic";
    if !stale("acpRegistryInstalledAgents", &|_| true) && !stale("agentInstances", &generic_only) {
        return Ok(());
    }
    commit_settings_with_retry(ctx, |latest| {
        let mut patch = Map::new();
        for (key, instances_only) in [
            ("acpRegistryInstalledAgents", false),
            ("agentInstances", true),
        ] {
            let mut entries = latest[key].as_object().cloned().unwrap_or_default();
            for (id, icon) in &icons {
                if let Some(entry) = entries.get_mut(id).and_then(Value::as_object_mut)
                    && (!instances_only || entry.get("driver") == Some(&json!("acp-generic")))
                {
                    entry.insert("icon".to_owned(), icon.clone());
                }
            }
            patch.insert(key.to_owned(), Value::Object(entries));
        }
        Ok(Value::Object(patch))
    })?;
    Ok(())
}
