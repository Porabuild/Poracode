//! ACP registry manifest caching, verified distribution download/install,
//! icon localization, atomic layout publication, and settings synchronization.
//!
//! Replaces the partial stub in [`super::detection_usage`] with full lifecycle
//! parity:
//! - Manifest fetch + offline cache (`cache/acp-registry.json`) with per-target
//!   SHA-256 verification and retired agent filtering.
//! - `npx` (with cache-corruption recovery) and `uvx` package instances.
//! - `binary` distribution resolution for native and Windows WSL targets,
//!   streaming download via `crate::runtime_download::download_verified`,
//!   Zip Slip-safe `.tar.gz`/`.zip`/`.tar.bz2` extraction, atomic staging/backup
//!   publication (`layoutVersion = 2`), and `.pending-delete-*` removal.
//! - SVG/PNG icon cache (`acp-registry/icons/icon-index.json` v1) normalizing
//!   `currentColor` -> `#000` into `poracode-local://` URLs.
//! - Atomic settings commits (`acpRegistryInstalledAgents`, `agentInstances`,
//!   `acpRegistryAutoInstallOptOuts`) and `lc-safe:v1:` auth secret sealing.

use std::collections::{BTreeSet, HashMap};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
#[cfg(not(windows))]
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use flate2::read::GzDecoder;
use serde_json::{Map, Value, json};
use tar::{Archive, EntryType};
use url::Url;
use uuid::Uuid;

pub(super) mod auto_update;

use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::runtime_download::download_verified;
use crate::settings_authority::{
    CompatSettingsWriteError, SettingsAuthority, read_compat_shared_object,
    write_compat_settings_patch,
};

use super::binary_exec::{
    command_for_binary, hidden_command, resolve_binary_with_search, run_command_with_timeout,
};
use super::detection::providers::acp_providers::probe_acp_generic_instance;
use super::detection::providers::{
    ConfiguredAgentInstance, acp_registry_npx_arg_rewrites, acp_registry_retired_reason,
    is_retired_acp_generic_id,
};
use super::detection_usage::{AGENT_DETECTION_SPECS, iso_now, now_ms};
use super::usage::secrets::{SECRET_PREFIX, UsageSecretStore};
#[cfg(windows)]
use super::wsl::to_wsl_unc_path;

pub const ACP_REGISTRY_INSTALL_DIR: &str = "acp-registry";
pub const ACP_REGISTRY_INSTALL_LAYOUT_VERSION: u32 = 2;
pub const PENDING_DELETE_PREFIX: &str = ".pending-delete-";
const ACP_REGISTRY_STAGING_PREFIX: &str = ".acp-staging-";
const ACP_REGISTRY_RECOVERY_PREFIX: &str = ".acp-recovery-";
const ACP_REGISTRY_SCRATCH_STALE_MS: u128 = 10 * 60 * 1000;
const REMOVE_RETRY_DELAYS_MS: [u64; 4] = [0, 100, 250, 600];

const ICON_INDEX_FILENAME: &str = "icon-index.json";
const ICON_INDEX_VERSION: u64 = 1;

const MAX_REGISTRY_BYTES: u64 = 16 * 1024 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ICON_BYTES: u64 = 4 * 1024 * 1024;
const REGISTRY_INSTALL_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const NPX_PREFETCH_TIMEOUT: Duration = Duration::from_secs(90);

static PENDING_DELETE_SEQ: AtomicU64 = AtomicU64::new(0);
static INSTALL_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();

fn version_install_lock(version_dir: &Path) -> Arc<Mutex<()>> {
    let map = INSTALL_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    Arc::clone(
        guard
            .entry(version_dir.to_path_buf())
            .or_insert_with(|| Arc::new(Mutex::new(()))),
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InstallTarget {
    Native,
    Wsl { distro: String },
}

impl InstallTarget {
    fn parse(raw: Option<&Value>) -> Result<Self, String> {
        let Some(val) = raw else {
            return Ok(Self::Native);
        };
        if val.is_null() {
            return Ok(Self::Native);
        }
        match val.get("kind").and_then(Value::as_str) {
            None | Some("native") => Ok(Self::Native),
            Some("wsl") => {
                let distro = val
                    .get("distro")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "WSL target distro is required.".to_owned())?;
                Ok(Self::Wsl {
                    distro: distro.to_owned(),
                })
            }
            Some(other) => Err(format!("Unsupported ACP install target kind: {other}")),
        }
    }
}

pub struct AcpRegistryContext<'a> {
    pub base_dir: &'a Path,
    pub db: &'a EmbeddedDb,
    pub settings: Option<&'a SettingsAuthority>,
    pub events: &'a EventBus,
    pub http_agent: &'a ureq::Agent,
    pub registry_url: &'a str,
    pub search_path_override: Option<&'a [PathBuf]>,
    pub skip_warm_probe: bool,
    pub launch_guard: super::launch_guard::LaunchGuard,
    /// Stops the live sessions of an adapter kind.
    pub close_sessions: Option<&'a dyn Fn(&str)>,
}

/// The adapter that runs a registry agent: its first-class one, else the
/// generic ACP adapter under the agent's id.
fn default_adapter_kind(agent_id: &str) -> String {
    AGENT_DETECTION_SPECS
        .iter()
        .find(|spec| spec.first_class_acp_registry_id == Some(agent_id))
        .map_or_else(
            || format!("acp-generic:{agent_id}"),
            |spec| spec.kind.to_owned(),
        )
}

fn cache_path(base_dir: &Path) -> PathBuf {
    base_dir.join("cache").join("acp-registry.json")
}

fn install_root(base_dir: &Path) -> PathBuf {
    base_dir.join(ACP_REGISTRY_INSTALL_DIR)
}

fn agent_install_dir(base_dir: &Path, agent_id: &str) -> PathBuf {
    install_root(base_dir).join(agent_id)
}

fn validate_install_component(value: &str) -> Result<(), String> {
    let stem = value
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'));
    if !value
        .as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphanumeric)
        || value.ends_with('.')
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'+'))
        || reserved
    {
        return Err("Invalid ACP install path component.".to_owned());
    }
    Ok(())
}

fn check_install_directory(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if metadata.file_attributes() & 0x400 != 0 {
                    return Err("ACP install directory is a reparse point.".to_owned());
                }
            }
            if !metadata.is_dir() || metadata.file_type().is_symlink() {
                return Err("ACP install directory is not a regular directory.".to_owned());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    Ok(())
}

fn checked_agent_install_dir(base_dir: &Path, agent_id: &str) -> Result<PathBuf, String> {
    validate_install_component(agent_id)?;
    check_install_directory(&install_root(base_dir))?;
    let dir = agent_install_dir(base_dir, agent_id);
    check_install_directory(&dir)?;
    Ok(dir)
}

fn icons_dir(base_dir: &Path) -> PathBuf {
    install_root(base_dir).join("icons")
}

pub fn list_registry(ctx: &AcpRegistryContext<'_>) -> Result<Value, String> {
    let path = cache_path(ctx.base_dir);
    if let Some(manifest) = fetch_registry(ctx, &path) {
        return Ok(manifest);
    }

    if let Ok(text) = fs::read_to_string(&path)
        && let Ok(parsed) = serde_json::from_str::<Value>(&text)
    {
        return Ok(filter_retired_agents(parsed));
    }

    Ok(json!({ "version": "1.0.0", "agents": [] }))
}

/// The published manifest, kept at `path` for when it cannot be reached.
fn fetch_registry(ctx: &AcpRegistryContext<'_>, path: &Path) -> Option<Value> {
    let response = ctx
        .http_agent
        .get(ctx.registry_url)
        .header("Accept", "application/json")
        .call()
        .ok()
        .filter(|response| response.status().is_success())?;
    let mut raw = Vec::new();
    response
        .into_body()
        .as_reader()
        .take(MAX_REGISTRY_BYTES)
        .read_to_end(&mut raw)
        .ok()?;
    let parsed: Value = serde_json::from_slice(&raw).ok()?;
    parsed.get("agents").filter(|agents| agents.is_array())?;
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = write_atomic_bytes(path, &raw);
    Some(filter_retired_agents(parsed))
}

fn filter_retired_agents(mut manifest: Value) -> Value {
    if let Some(arr) = manifest.get_mut("agents").and_then(Value::as_array_mut) {
        arr.retain(|entry| {
            entry
                .get("id")
                .and_then(Value::as_str)
                .is_none_or(|id| !is_retired_acp_generic_id(id))
        });
    }
    manifest
}

pub fn install_agent(ctx: &AcpRegistryContext<'_>, params: &Value) -> Result<Value, String> {
    check_install_directory(&install_root(ctx.base_dir))?;
    prune_acp_registry_pending_deletes(ctx.base_dir);
    install_from(ctx, params, &list_registry(ctx)?)
}

fn install_from(
    ctx: &AcpRegistryContext<'_>,
    params: &Value,
    manifest: &Value,
) -> Result<Value, String> {
    let agent_id = params
        .get("agentId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "agentId is required".to_owned())?;
    validate_install_component(agent_id)?;

    if let Some(reason) = acp_registry_retired_reason(agent_id) {
        return Err(reason.to_owned());
    }

    let target = InstallTarget::parse(params.get("target"))?;
    let respect_opt_out = params
        .get("respectAutoInstallOptOut")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let agent = manifest
        .get("agents")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|entry| entry.get("id").and_then(Value::as_str) == Some(agent_id))
        })
        .cloned()
        .ok_or_else(|| format!("ACP registry agent not found: {agent_id}"))?;

    let agent_name = agent
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(agent_id)
        .to_owned();
    let agent_version = agent
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or("0.0.0")
        .to_owned();
    validate_install_component(&agent_version)?;

    let (initial_settings, _) = read_compat_shared_object(ctx.settings, Some(ctx.db))?;
    if respect_opt_out && has_auto_install_opt_out(&initial_settings, agent_id) {
        return Err(format!("{agent_name} ACP auto-install was disabled"));
    }

    let first_class = AGENT_DETECTION_SPECS
        .iter()
        .find(|spec| spec.first_class_acp_registry_id == Some(agent_id));
    let adapter_kind = params
        .get("adapterKind")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| default_adapter_kind(agent_id));
    let install_kind = params
        .get("installKind")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| {
            if first_class.is_some() {
                "first-class".to_owned()
            } else {
                "generic".to_owned()
            }
        });

    check_install_directory(&install_root(ctx.base_dir))?;
    check_install_directory(&icons_dir(ctx.base_dir))?;
    let resolved_icon = agent
        .get("icon")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|url| {
            cache_acp_registry_icon(ctx.http_agent, url, agent_id, &icons_dir(ctx.base_dir))
        });

    let built = build_instance(
        ctx,
        &agent,
        agent_id,
        &agent_name,
        &agent_version,
        resolved_icon.as_deref(),
        &target,
    )?;

    let existing_instance = initial_settings
        .get("agentInstances")
        .and_then(Value::as_object)
        .and_then(|map| map.get(agent_id));
    let merged_for_probe = merge_registry_instance(&built.instance, existing_instance);

    let probe_ok = if ctx.skip_warm_probe {
        true
    } else {
        warm_registry_install(ctx, &agent, agent_id, &merged_for_probe, &target)
    };

    if install_kind == "first-class" && has_binary_dist(&agent) && !probe_ok {
        let existing_cmd = existing_command_for_target(existing_instance, &target);
        let built_cmd = built
            .instance
            .pointer("/config/binary")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let reinstalls_same = existing_cmd.is_some() && existing_cmd == built_cmd;
        if !reinstalls_same {
            if let Some(ref dir) = built.install_dir {
                remove_acp_registry_install_dir(dir);
            }
            return Err(format!(
                "{agent_name} ACP server did not complete initialization"
            ));
        }
    }

    let installed = commit_settings_with_retry(ctx, |latest| {
        if respect_opt_out && has_auto_install_opt_out(latest, agent_id) {
            if let Some(ref dir) = built.install_dir {
                remove_acp_registry_install_dir(dir);
            }
            return Err(format!("{agent_name} ACP auto-install was disabled"));
        }

        let mut instances = latest
            .get("agentInstances")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let merged_instance = merge_registry_instance(&built.instance, instances.get(agent_id));
        instances.insert(agent_id.to_owned(), merged_instance);

        let mut opt_outs = latest
            .get("acpRegistryAutoInstallOptOuts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        opt_outs.retain(|entry| entry.as_str() != Some(agent_id));

        let mut installed_map = latest
            .get("acpRegistryInstalledAgents")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let record = build_install_record(
            agent_id,
            &agent_name,
            &agent_version,
            resolved_icon.as_deref(),
            &adapter_kind,
            &install_kind,
            &target,
            &built.target_name,
            installed_map.get(agent_id),
        );
        installed_map.insert(agent_id.to_owned(), record);

        let mut patch = Map::new();
        patch.insert("agentInstances".to_owned(), Value::Object(instances));
        patch.insert(
            "acpRegistryAutoInstallOptOuts".to_owned(),
            Value::Array(opt_outs),
        );
        patch.insert(
            "acpRegistryInstalledAgents".to_owned(),
            Value::Object(installed_map),
        );
        Ok(Value::Object(patch))
    })?;

    Ok(json!({ "installed": installed }))
}

pub fn update_agent(ctx: &AcpRegistryContext<'_>, params: &Value) -> Result<Value, String> {
    install_agent(ctx, params)
}

pub fn remove_agent(ctx: &AcpRegistryContext<'_>, params: &Value) -> Result<Value, String> {
    let agent_id = params
        .get("agentId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "agentId is required".to_owned())?;
    validate_install_component(agent_id)?;

    let (snapshot, _) = read_compat_shared_object(ctx.settings, Some(ctx.db))?;
    let wsl_distros: Vec<String> = if cfg!(windows) {
        snapshot
            .pointer(&format!(
                "/acpRegistryInstalledAgents/{agent_id}/installations/wsl"
            ))
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    let install_dir = checked_agent_install_dir(ctx.base_dir, agent_id)?;
    // Running processes would outlive the install, and hold its files open.
    if let Some(close) = ctx.close_sessions {
        let kind = snapshot
            .pointer(&format!(
                "/acpRegistryInstalledAgents/{agent_id}/adapterKind"
            ))
            .and_then(Value::as_str)
            .map_or_else(|| default_adapter_kind(agent_id), str::to_owned);
        close(&kind);
    }
    remove_acp_registry_install_dir(&install_dir);
    #[cfg(windows)]
    for distro in &wsl_distros {
        if let Some(home) = resolve_wsl_home(distro)
            && let Ok(unc) = to_wsl_unc_path(
                distro,
                &format!("{home}/.poracode/{ACP_REGISTRY_INSTALL_DIR}/{agent_id}"),
            )
        {
            remove_acp_registry_install_dir(Path::new(&unc));
        }
    }
    #[cfg(not(windows))]
    let _ = &wsl_distros;

    let installed = commit_settings_with_retry(ctx, |latest| {
        let mut patch = Map::new();
        let qualified = format!("acp-generic:{agent_id}");

        let mut installed_map = latest
            .get("acpRegistryInstalledAgents")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        installed_map.remove(agent_id);
        patch.insert(
            "acpRegistryInstalledAgents".to_owned(),
            Value::Object(installed_map),
        );

        let mut opt_outs = latest
            .get("acpRegistryAutoInstallOptOuts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if !opt_outs.iter().any(|v| v.as_str() == Some(agent_id)) {
            opt_outs.push(Value::String(agent_id.to_owned()));
        }
        patch.insert(
            "acpRegistryAutoInstallOptOuts".to_owned(),
            Value::Array(opt_outs),
        );

        for map_key in [
            "agentInstances",
            "providerConfigs",
            "lastPresentationModeByAgent",
            "agentSettings",
            "agentHookSupport",
        ] {
            if let Some(mut map) = latest.get(map_key).and_then(Value::as_object).cloned() {
                let removed = map.remove(agent_id).is_some() | map.remove(&qualified).is_some();
                if removed {
                    patch.insert(map_key.to_owned(), Value::Object(map));
                }
            }
        }

        if let Some(disabled) = latest.get("disabledAgents").and_then(Value::as_array) {
            let filtered: Vec<Value> = disabled
                .iter()
                .filter(|v| {
                    v.as_str()
                        .is_none_or(|s| s != agent_id && s != qualified.as_str())
                })
                .cloned()
                .collect();
            if filtered.len() != disabled.len() {
                patch.insert("disabledAgents".to_owned(), Value::Array(filtered));
            }
        }

        for keyed_list in ["hiddenModels", "favoriteModels", "recentModels"] {
            if let Some(arr) = latest.get(keyed_list).and_then(Value::as_array) {
                let prefix_raw = format!("{agent_id}:");
                let prefix_qual = format!("{qualified}:");
                let filtered: Vec<Value> = arr
                    .iter()
                    .filter(|v| {
                        v.as_str().is_none_or(|s| {
                            !s.starts_with(&prefix_raw) && !s.starts_with(&prefix_qual)
                        })
                    })
                    .cloned()
                    .collect();
                if filtered.len() != arr.len() {
                    patch.insert(keyed_list.to_owned(), Value::Array(filtered));
                }
            }
        }

        Ok(Value::Object(patch))
    })?;

    Ok(json!({ "installed": installed }))
}

pub fn set_agent_auth(ctx: &AcpRegistryContext<'_>, params: &Value) -> Result<Value, String> {
    let agent_id = params
        .get("agentId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "agentId is required".to_owned())?;
    validate_install_component(agent_id)?;

    // Accept `environment` per shared TS contract and fall back to `auth` for
    // mobile parity (HostParityServices.swift).
    let env_obj = params
        .get("environment")
        .or_else(|| params.get("auth"))
        .and_then(Value::as_object)
        .ok_or_else(|| "environment object is required".to_owned())?;

    let secret_store = UsageSecretStore::new(ctx.base_dir.to_path_buf());
    let mut sealed_updates: Vec<(String, Option<String>)> = Vec::with_capacity(env_obj.len());
    for (key, raw_val) in env_obj {
        let val_str = raw_val
            .as_str()
            .ok_or_else(|| format!("Environment value for '{key}' must be a string"))?;
        if val_str.is_empty() {
            sealed_updates.push((key.clone(), None));
        } else {
            let sealed = if val_str.starts_with(SECRET_PREFIX) {
                val_str.to_owned()
            } else {
                secret_store.encrypt_value(val_str)?
            };
            sealed_updates.push((key.clone(), Some(sealed)));
        }
    }

    let installed = commit_settings_with_retry(ctx, |latest| {
        let mut instances = latest
            .get("agentInstances")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let existing = instances
            .get(agent_id)
            .cloned()
            .ok_or_else(|| format!("ACP registry agent is not installed: {agent_id}"))?;
        if existing.get("driver").and_then(Value::as_str) != Some("acp-generic") {
            return Err(format!("ACP registry agent is not installed: {agent_id}"));
        }

        let mut env_map = existing
            .get("environment")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        for (key, sealed_opt) in &sealed_updates {
            match sealed_opt {
                Some(sealed) => {
                    env_map.insert(key.clone(), json!({ "value": sealed, "sensitive": true }));
                }
                None => {
                    env_map.remove(key);
                }
            }
        }

        let mut updated = existing
            .as_object()
            .cloned()
            .ok_or_else(|| format!("Invalid instance configuration for {agent_id}"))?;
        if env_map.is_empty() {
            updated.remove("environment");
        } else {
            updated.insert("environment".to_owned(), Value::Object(env_map));
        }
        instances.insert(agent_id.to_owned(), Value::Object(updated));

        Ok(json!({ "agentInstances": instances }))
    })?;

    Ok(json!({ "installed": installed }))
}

struct BuiltInstance {
    instance: Value,
    target_name: String,
    install_dir: Option<PathBuf>,
}

fn build_instance(
    ctx: &AcpRegistryContext<'_>,
    agent: &Value,
    agent_id: &str,
    agent_name: &str,
    agent_version: &str,
    icon: Option<&str>,
    target: &InstallTarget,
) -> Result<BuiltInstance, String> {
    let dist = agent
        .get("distribution")
        .and_then(Value::as_object)
        .ok_or_else(|| format!("{agent_name} does not include a supported distribution"))?;

    if let Some(npx) = dist.get("npx").and_then(Value::as_object) {
        let instance =
            build_package_instance(agent_id, agent_name, agent_version, icon, "npx", npx)?;
        return Ok(BuiltInstance {
            instance,
            target_name: "npx".to_owned(),
            install_dir: None,
        });
    }
    if let Some(uvx) = dist.get("uvx").and_then(Value::as_object) {
        let instance =
            build_package_instance(agent_id, agent_name, agent_version, icon, "uvx", uvx)?;
        return Ok(BuiltInstance {
            instance,
            target_name: "uvx".to_owned(),
            install_dir: None,
        });
    }
    if let Some(binary_targets) = dist.get("binary").and_then(Value::as_object) {
        return build_binary_instance(
            ctx.http_agent,
            ctx.base_dir,
            agent_id,
            agent_name,
            agent_version,
            icon,
            binary_targets,
            target,
        );
    }

    Err(format!(
        "{agent_name} does not include a supported distribution"
    ))
}

fn build_package_instance(
    agent_id: &str,
    agent_name: &str,
    agent_version: &str,
    icon: Option<&str>,
    command: &str,
    dist: &Map<String, Value>,
) -> Result<Value, String> {
    let package = dist
        .get("package")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("{agent_name} {command} distribution is missing package name"))?;

    let raw_args: Vec<String> = dist
        .get("args")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let dist_args = if command == "npx" {
        apply_npx_args_override(agent_id, raw_args)
    } else {
        raw_args
    };

    let mut full_args = Vec::with_capacity(dist_args.len() + 2);
    if command == "npx" {
        full_args.push("-y".to_owned());
    }
    full_args.push(package.to_owned());
    full_args.extend(dist_args);

    let env_map = build_non_sensitive_env(dist.get("env").and_then(Value::as_object));

    let mut obj = Map::new();
    obj.insert("id".to_owned(), json!(agent_id));
    obj.insert("driver".to_owned(), json!("acp-generic"));
    obj.insert("displayName".to_owned(), json!(agent_name));
    obj.insert("version".to_owned(), json!(agent_version));
    if let Some(ic) = icon {
        obj.insert("icon".to_owned(), json!(ic));
    }
    obj.insert("enabled".to_owned(), json!(true));
    if !env_map.is_empty() {
        obj.insert("environment".to_owned(), Value::Object(env_map));
    }
    obj.insert(
        "config".to_owned(),
        json!({
            "binary": command,
            "args": full_args,
            "cwd": "project",
            "authMode": "none",
        }),
    );
    Ok(Value::Object(obj))
}

fn apply_npx_args_override(agent_id: &str, mut args: Vec<String>) -> Vec<String> {
    for &(flag, old_val, new_val) in acp_registry_npx_arg_rewrites(agent_id) {
        if let Some(idx) = args.iter().position(|a| a == flag)
            && args.get(idx + 1).map(String::as_str) == Some(old_val)
        {
            args[idx + 1] = new_val.to_owned();
        }
    }
    args
}

#[allow(clippy::too_many_arguments)]
fn build_binary_instance(
    http_agent: &ureq::Agent,
    base_dir: &Path,
    agent_id: &str,
    agent_name: &str,
    agent_version: &str,
    icon: Option<&str>,
    binary_targets: &Map<String, Value>,
    target: &InstallTarget,
) -> Result<BuiltInstance, String> {
    let target_name = binary_target_for_install(target)?;
    let target_obj = binary_targets
        .get(&target_name)
        .and_then(Value::as_object)
        .ok_or_else(|| format!("{agent_name} does not publish a binary for {target_name}"))?;

    let archive_url = target_obj
        .get("archive")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("{agent_name} {agent_version} binary entry missing archive URL"))?;
    let cmd_spec = target_obj
        .get("cmd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("{agent_name} {agent_version} binary entry missing cmd"))?;

    let expected_sha = match target_obj.get("sha256") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.len() == 64 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
                Some(trimmed.to_ascii_lowercase())
            } else {
                return Err(format!(
                    "{agent_name} {agent_version} has a malformed sha256 in the registry manifest"
                ));
            }
        }
        Some(_) => {
            return Err(format!(
                "{agent_name} {agent_version} has a malformed sha256 in the registry manifest"
            ));
        }
    };

    let staging_name = format!(
        "{ACP_REGISTRY_STAGING_PREFIX}{}-{}",
        std::process::id(),
        Uuid::new_v4()
    );
    let archive_name = archive_file_name(archive_url);
    let clean_cmd = cmd_spec.trim_start_matches("./");
    if !is_safe_relative_str(clean_cmd) {
        return Err(format!("Unsafe command path in ACP manifest: {clean_cmd}"));
    }

    let (
        install_dir,
        command_path,
        staging_root,
        staging_install_dir,
        staging_linux_dir,
        wsl_distro,
    ) = match target {
        InstallTarget::Native => {
            validate_install_component(agent_version)?;
            let version_root = checked_agent_install_dir(base_dir, agent_id)?.join(agent_version);
            check_install_directory(&version_root)?;
            let install_dir = version_root.join("bin");
            let cmd_path = resolve_installed_command_path(&install_dir, clean_cmd)?
                .to_string_lossy()
                .into_owned();
            let staging_root = version_root.join(&staging_name);
            let staging_install_dir = staging_root.join("bin");
            (
                install_dir,
                cmd_path,
                staging_root,
                staging_install_dir,
                None::<String>,
                None::<&str>,
            )
        }
        InstallTarget::Wsl { distro } => {
            #[cfg(not(windows))]
            {
                let _ = distro;
                return Err("WSL ACP registry installs are only available on Windows".to_owned());
            }
            #[cfg(windows)]
            {
                let home = resolve_wsl_home(distro)
                    .ok_or_else(|| format!("Unable to resolve home directory for WSL {distro}"))?;
                let linux_root = format!(
                    "{home}/.poracode/{ACP_REGISTRY_INSTALL_DIR}/{agent_id}/{agent_version}"
                );
                let linux_bin = format!("{linux_root}/bin");
                let install_dir = PathBuf::from(to_wsl_unc_path(distro, &linux_bin)?);
                let cmd_path = format!("{linux_bin}/{clean_cmd}");
                let staging_linux_bin = format!("{linux_root}/{staging_name}/bin");
                let staging_root = PathBuf::from(to_wsl_unc_path(
                    distro,
                    &format!("{linux_root}/{staging_name}"),
                )?);
                let staging_install_dir =
                    PathBuf::from(to_wsl_unc_path(distro, &staging_linux_bin)?);
                (
                    install_dir,
                    cmd_path,
                    staging_root,
                    staging_install_dir,
                    Some(staging_linux_bin),
                    Some(distro.as_str()),
                )
            }
        }
    };

    let version_dir = install_dir
        .parent()
        .ok_or_else(|| "Invalid ACP install directory layout".to_owned())?;
    check_install_directory(version_dir)?;
    check_install_directory(&install_dir)?;
    fs::create_dir_all(version_dir)
        .map_err(|e| format!("Failed creating ACP version directory: {e}"))?;

    let lock_arc = version_install_lock(version_dir);
    let _install_guard = lock_arc.lock().unwrap_or_else(|p| p.into_inner());

    recover_orphaned_install(&install_dir);
    cleanup_stale_install_scratch(version_dir);

    let archive_path = staging_root.join(&archive_name);
    let staged_outcome: Result<(), String> = (|| {
        fs::create_dir_all(&staging_install_dir)
            .map_err(|e| format!("Failed creating staging directory: {e}"))?;

        if let Err(err) = download_asset(
            http_agent,
            archive_url,
            &archive_path,
            expected_sha.as_deref(),
            MAX_ARCHIVE_BYTES,
        ) {
            if err == "sha256-mismatch" {
                return Err(format!(
                    "{agent_name} {agent_version} archive SHA-256 mismatch"
                ));
            }
            return Err(format!(
                "Failed downloading {agent_name} {agent_version}: {err}"
            ));
        }

        extract_archive(&archive_path, &staging_install_dir)?;

        let readable_cmd_path = resolve_installed_command_path(&staging_install_dir, clean_cmd)?;
        if !readable_cmd_path.exists() {
            if let Some(parent) = readable_cmd_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed preparing binary destination: {e}"))?;
            }
            fs::copy(&archive_path, &readable_cmd_path)
                .map_err(|e| format!("Failed placing {agent_name} binary: {e}"))?;
        }

        if let (Some(distro), Some(linux_dir)) = (wsl_distro, staging_linux_dir.as_deref()) {
            #[cfg(windows)]
            chmod_wsl_install_dir(distro, linux_dir, agent_name)?;
            #[cfg(not(windows))]
            let _ = (distro, linux_dir);
        } else {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mut perms = fs::metadata(&readable_cmd_path)
                    .map_err(|e| format!("Failed reading binary metadata: {e}"))?
                    .permissions();
                perms.set_mode(0o755);
                fs::set_permissions(&readable_cmd_path, perms)
                    .map_err(|e| format!("Failed setting executable permissions: {e}"))?;
            }
        }

        publish_staged_install(&staging_install_dir, &install_dir)?;
        Ok(())
    })();

    if let Err(err) = staged_outcome {
        let _ = fs::remove_dir_all(&staging_root);
        return Err(err);
    }
    let _ = fs::remove_dir_all(&staging_root);

    let args: Vec<String> = target_obj
        .get("args")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let raw_env = target_obj.get("env").and_then(Value::as_object);

    let mut env_cmd = Map::new();
    env_cmd.insert("binary".to_owned(), json!(command_path));
    env_cmd.insert("args".to_owned(), json!(args));
    if let Some(env_map) = raw_env
        && !env_map.is_empty()
    {
        env_cmd.insert("env".to_owned(), Value::Object(env_map.clone()));
    }
    env_cmd.insert("version".to_owned(), json!(agent_version));

    let environment_commands = match target {
        InstallTarget::Native => json!({ "native": Value::Object(env_cmd) }),
        InstallTarget::Wsl { distro } => {
            json!({ "wsl": { distro: Value::Object(env_cmd) } })
        }
    };

    let mut instance_obj = Map::new();
    instance_obj.insert("id".to_owned(), json!(agent_id));
    instance_obj.insert("driver".to_owned(), json!("acp-generic"));
    instance_obj.insert("displayName".to_owned(), json!(agent_name));
    instance_obj.insert("version".to_owned(), json!(agent_version));
    if let Some(ic) = icon {
        instance_obj.insert("icon".to_owned(), json!(ic));
    }
    instance_obj.insert("enabled".to_owned(), json!(true));
    instance_obj.insert(
        "config".to_owned(),
        json!({
            "binary": command_path,
            "args": args,
            "cwd": "project",
            "authMode": "none",
            "environmentCommands": environment_commands,
        }),
    );

    Ok(BuiltInstance {
        instance: Value::Object(instance_obj),
        target_name,
        install_dir: Some(install_dir),
    })
}

fn has_binary_dist(agent: &Value) -> bool {
    agent
        .pointer("/distribution/binary")
        .and_then(Value::as_object)
        .is_some_and(|m| !m.is_empty())
}

fn binary_target_for_install(target: &InstallTarget) -> Result<String, String> {
    match target {
        InstallTarget::Native => {
            let os = if cfg!(target_os = "macos") {
                "darwin"
            } else if cfg!(target_os = "windows") {
                "windows"
            } else {
                "linux"
            };
            let arch = if cfg!(target_arch = "aarch64") {
                "aarch64"
            } else {
                "x86_64"
            };
            Ok(format!("{os}-{arch}"))
        }
        InstallTarget::Wsl { distro } => {
            #[cfg(not(windows))]
            {
                let _ = distro;
                Err("WSL ACP registry installs are only available on Windows".to_owned())
            }
            #[cfg(windows)]
            {
                let out = run_wsl_command(distro, &["uname", "-m"])?;
                let arch = out.trim().to_ascii_lowercase();
                match arch.as_str() {
                    "x86_64" | "amd64" => Ok("linux-x86_64".to_owned()),
                    "aarch64" | "arm64" => Ok("linux-aarch64".to_owned()),
                    other => Err(format!(
                        "Unsupported WSL architecture for {distro}: {}",
                        if other.is_empty() { "unknown" } else { other }
                    )),
                }
            }
        }
    }
}

fn archive_file_name(raw_url: &str) -> String {
    Url::parse(raw_url)
        .ok()
        .and_then(|parsed| {
            parsed
                .path_segments()
                .and_then(|mut segs| segs.next_back().map(str::to_owned))
        })
        .filter(|name| !name.is_empty() && !name.contains("..") && !name.contains(['/', '\\']))
        .unwrap_or_else(|| "download".to_owned())
}

fn resolve_installed_command_path(install_dir: &Path, clean_cmd: &str) -> Result<PathBuf, String> {
    let rel = Path::new(clean_cmd);
    if !is_safe_relative_path(rel) {
        return Err(format!("Unsafe command path in ACP manifest: {clean_cmd}"));
    }
    Ok(install_dir.join(rel))
}

fn is_safe_relative_path(path: &Path) -> bool {
    let mut saw_normal = false;
    for comp in path.components() {
        match comp {
            Component::Normal(_) => saw_normal = true,
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return false,
        }
    }
    saw_normal
}

fn is_safe_relative_str(raw: &str) -> bool {
    if raw.is_empty() || raw.contains('\0') || raw.starts_with('/') || raw.starts_with('\\') {
        return false;
    }
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' {
        return false;
    }
    for segment in raw.split(['/', '\\']) {
        if segment == ".." {
            return false;
        }
    }
    is_safe_relative_path(Path::new(raw))
}

fn check_link_target_stays_inside(entry_path: &Path, target: &Path) -> Result<(), String> {
    let target_str = target.to_string_lossy();
    if target_str.contains('\0')
        || target.is_absolute()
        || target_str.starts_with('/')
        || target_str.starts_with('\\')
        || (target_str.len() >= 2 && target_str.as_bytes()[1] == b':')
    {
        return Err(format!(
            "Archive link target escapes install directory: {}",
            target.display()
        ));
    }

    let mut depth: isize = 0;
    if let Some(parent) = entry_path.parent() {
        for comp in parent.components() {
            match comp {
                Component::Normal(_) => depth += 1,
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err("Archive entry path escapes install directory".to_owned());
                }
            }
        }
    }
    for comp in target.components() {
        match comp {
            Component::Normal(_) => depth += 1,
            Component::CurDir => {}
            Component::ParentDir => {
                depth -= 1;
                if depth < 0 {
                    return Err(format!(
                        "Archive link escapes install root: {}",
                        target.display()
                    ));
                }
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err("Archive link target escapes install directory".to_owned());
            }
        }
    }
    Ok(())
}

pub(crate) fn extract_archive(archive_path: &Path, install_dir: &Path) -> Result<(), String> {
    let lower = archive_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    if lower.ends_with(".zip") {
        validate_zip_paths(archive_path)?;
        extract_zip(archive_path, install_dir)?;
        verify_extracted_tree_confined(install_dir)?;
        return Ok(());
    }

    if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
        let file = File::open(archive_path)
            .map_err(|e| format!("Failed opening archive {}: {e}", archive_path.display()))?;
        let gz = GzDecoder::new(file);
        let mut archive = Archive::new(gz);
        extract_tar_safely(&mut archive, install_dir)?;
        verify_extracted_tree_confined(install_dir)?;
        return Ok(());
    }

    if lower.ends_with(".tar.bz2") || lower.ends_with(".tbz2") {
        validate_tar_list_cli(archive_path)?;
        let out = hidden_command("tar")
            .args([
                "-xf",
                &archive_path.to_string_lossy(),
                "-C",
                &install_dir.to_string_lossy(),
            ])
            .output()
            .map_err(|e| format!("Failed running tar extractor: {e}"))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            return Err(format!("tar extraction failed: {}", stderr.trim()));
        }
        verify_extracted_tree_confined(install_dir)?;
        return Ok(());
    }

    Ok(())
}

fn extract_tar_safely<R: Read>(archive: &mut Archive<R>, install_dir: &Path) -> Result<(), String> {
    fs::create_dir_all(install_dir).map_err(|e| format!("Failed creating extraction root: {e}"))?;
    let entries = archive
        .entries()
        .map_err(|e| format!("Failed reading tar entries: {e}"))?;

    for entry_res in entries {
        let mut entry = entry_res.map_err(|e| format!("Malformed tar entry: {e}"))?;
        let rel = entry
            .path()
            .map_err(|e| format!("Invalid tar entry path: {e}"))?
            .into_owned();
        if rel.as_os_str().is_empty() || rel == Path::new(".") {
            continue;
        }
        if !is_safe_relative_path(&rel) {
            return Err(format!(
                "Archive path traversal rejected: {}",
                rel.display()
            ));
        }
        let kind = entry.header().entry_type();
        if matches!(kind, EntryType::Symlink | EntryType::Link) {
            if let Ok(Some(target)) = entry.link_name() {
                check_link_target_stays_inside(&rel, &target)?;
            } else {
                return Err("Archive link entry missing target".to_owned());
            }
        }
        if let Err(err) = entry.unpack_in(install_dir) {
            return Err(format!(
                "Failed extracting archive entry {}: {err}",
                rel.display()
            ));
        }
    }
    Ok(())
}

fn validate_tar_list_cli(archive_path: &Path) -> Result<(), String> {
    let out = hidden_command("tar")
        .args(["-tf", &archive_path.to_string_lossy()])
        .output()
        .map_err(|e| format!("Failed listing tar archive: {e}"))?;
    if !out.status.success() {
        return Err("Failed inspecting tar.bz2 archive entries".to_owned());
    }
    let listing = String::from_utf8_lossy(&out.stdout);
    for raw in listing.lines() {
        let line = raw.trim();
        if line.is_empty() || line == "." || line == "./" {
            continue;
        }
        let normalized = line.trim_start_matches("./").trim_end_matches('/');
        if !normalized.is_empty() && !is_safe_relative_str(normalized) {
            return Err(format!("Archive path traversal rejected: {line}"));
        }
    }
    Ok(())
}

/// Parse the ZIP Central Directory (`PK\x05\x06` / `PK\x01\x02`) to reject any
/// entry with path traversal (`..`, leading `/` or `\`, or drive prefixes) before
/// delegating extraction to the OS ZIP tool.
fn validate_zip_paths(archive_path: &Path) -> Result<(), String> {
    let mut file = File::open(archive_path)
        .map_err(|e| format!("Failed opening ZIP archive {}: {e}", archive_path.display()))?;
    let len = file
        .metadata()
        .map_err(|e| format!("Failed reading ZIP metadata: {e}"))?
        .len();
    if len < 22 {
        return Err("Invalid ZIP archive (too small)".to_owned());
    }
    let tail_len = usize::try_from(len.min(66_000)).unwrap_or(66_000);
    file.seek(SeekFrom::End(-(tail_len as i64)))
        .map_err(|e| format!("Failed seeking ZIP trailer: {e}"))?;
    let mut tail = vec![0u8; tail_len];
    file.read_exact(&mut tail)
        .map_err(|e| format!("Failed reading ZIP trailer: {e}"))?;

    let eocd_pos = tail
        .windows(4)
        .rposition(|w| w == b"PK\x05\x06")
        .ok_or_else(|| "Invalid ZIP archive (missing End of Central Directory)".to_owned())?;
    if eocd_pos + 22 > tail.len() {
        return Err("Truncated ZIP End of Central Directory".to_owned());
    }
    let cd_size = u32::from_le_bytes([
        tail[eocd_pos + 12],
        tail[eocd_pos + 13],
        tail[eocd_pos + 14],
        tail[eocd_pos + 15],
    ]);
    let cd_offset = u32::from_le_bytes([
        tail[eocd_pos + 16],
        tail[eocd_pos + 17],
        tail[eocd_pos + 18],
        tail[eocd_pos + 19],
    ]);
    let cd_entries = u16::from_le_bytes([tail[eocd_pos + 10], tail[eocd_pos + 11]]);

    let cd_end = u64::from(cd_offset) + u64::from(cd_size);
    if cd_end > len || u64::from(cd_size) > MAX_ARCHIVE_BYTES {
        return Err("ZIP Central Directory exceeds archive bounds".to_owned());
    }
    let mut cd = vec![0u8; cd_size as usize];
    file.seek(SeekFrom::Start(u64::from(cd_offset)))
        .map_err(|e| format!("Failed seeking ZIP Central Directory: {e}"))?;
    file.read_exact(&mut cd)
        .map_err(|e| format!("Failed reading ZIP Central Directory: {e}"))?;

    let mut pos = 0usize;
    for _ in 0..cd_entries {
        if pos + 46 > cd.len() || &cd[pos..pos + 4] != b"PK\x01\x02" {
            return Err("Malformed ZIP Central Directory header".to_owned());
        }
        let name_len = u16::from_le_bytes([cd[pos + 28], cd[pos + 29]]) as usize;
        let extra_len = u16::from_le_bytes([cd[pos + 30], cd[pos + 31]]) as usize;
        let comment_len = u16::from_le_bytes([cd[pos + 32], cd[pos + 33]]) as usize;
        let entry_end = pos + 46 + name_len + extra_len + comment_len;
        if entry_end > cd.len() {
            return Err("Truncated ZIP Central Directory entry".to_owned());
        }
        let name = String::from_utf8_lossy(&cd[pos + 46..pos + 46 + name_len]);
        let normalized = name.trim_end_matches(['/', '\\']);
        if !normalized.is_empty() && !is_safe_relative_str(normalized) {
            return Err(format!("ZIP path traversal rejected: {name}"));
        }
        pos = entry_end;
    }
    Ok(())
}

fn extract_zip(archive_path: &Path, install_dir: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut cmd = hidden_command("powershell.exe");
        cmd.args([
            "-NoLogo",
            "-NoProfile",
            "-Command",
            "$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $env:PORACODE_ACP_ARCHIVE_PATH -DestinationPath $env:PORACODE_ACP_INSTALL_DIR -Force",
        ]);
        // Strip inherited PSMODULEPATH so PowerShell 5.1 resolves its own
        // compatible Microsoft.PowerShell.Archive module.
        cmd.env_clear();
        for (k, v) in env::vars() {
            if !k.eq_ignore_ascii_case("PSMODULEPATH") {
                cmd.env(k, v);
            }
        }
        cmd.env("PORACODE_ACP_ARCHIVE_PATH", archive_path);
        cmd.env("PORACODE_ACP_INSTALL_DIR", install_dir);
        let out = cmd
            .output()
            .map_err(|e| format!("Failed invoking powershell.exe Expand-Archive: {e}"))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            return Err(format!("ZIP extraction failed: {}", stderr.trim()));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let out = Command::new("unzip")
            .args([
                "-q",
                "-o",
                &archive_path.to_string_lossy(),
                "-d",
                &install_dir.to_string_lossy(),
            ])
            .output()
            .map_err(|e| format!("Failed invoking unzip: {e}"))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            return Err(format!("ZIP extraction failed: {}", stderr.trim()));
        }
        Ok(())
    }
}

fn verify_extracted_tree_confined(root: &Path) -> Result<(), String> {
    let canonical_root =
        fs::canonicalize(root).map_err(|e| format!("Failed canonicalizing extracted dir: {e}"))?;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                let resolved = fs::canonicalize(&path).map_err(|e| {
                    format!(
                        "Broken or unsafe symlink in extracted archive ({}): {e}",
                        path.display()
                    )
                })?;
                if !resolved.starts_with(&canonical_root) {
                    return Err(format!(
                        "Archive symlink escapes install root: {}",
                        path.display()
                    ));
                }
            } else if meta.is_dir() {
                stack.push(path);
            }
        }
    }
    Ok(())
}

fn recover_orphaned_install(install_dir: &Path) {
    if install_dir.exists() {
        return;
    }
    let Some(parent) = install_dir.parent() else {
        return;
    };
    let Some(base_name) = install_dir.file_name().and_then(|s| s.to_str()) else {
        return;
    };
    let prefix = format!("{ACP_REGISTRY_RECOVERY_PREFIX}backup-{base_name}-");
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    let mut backups: Vec<(PathBuf, SystemTime)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let name_str = name.to_str()?;
            if !name_str.starts_with(&prefix) {
                return None;
            }
            let modified = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .unwrap_or(UNIX_EPOCH);
            Some((entry.path(), modified))
        })
        .collect();
    backups.sort_by_key(|a| std::cmp::Reverse(a.1));
    if let Some((newest, _)) = backups.first() {
        let _ = fs::rename(newest, install_dir);
    }
}

fn cleanup_stale_install_scratch(version_dir: &Path) {
    let Ok(entries) = fs::read_dir(version_dir) else {
        return;
    };
    let now_secs = now_ms() / 1000;
    let stale_secs = (ACP_REGISTRY_SCRATCH_STALE_MS / 1000) as u64;
    let cutoff = now_secs as u64;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.starts_with(ACP_REGISTRY_STAGING_PREFIX)
            && !name_str.starts_with(ACP_REGISTRY_RECOVERY_PREFIX)
        {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        let Ok(elapsed) = modified.duration_since(UNIX_EPOCH) else {
            continue;
        };
        if cutoff.saturating_sub(elapsed.as_secs()) >= stale_secs {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

fn publish_staged_install(staging_install_dir: &Path, install_dir: &Path) -> Result<(), String> {
    let parent = install_dir
        .parent()
        .ok_or_else(|| "Invalid ACP install dir parent".to_owned())?;
    let base_name = install_dir
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("bin");
    let backup_dir = parent.join(format!(
        "{ACP_REGISTRY_RECOVERY_PREFIX}backup-{base_name}-{}-{}",
        std::process::id(),
        Uuid::new_v4()
    ));

    let had_existing = install_dir.exists();
    if had_existing {
        fs::rename(install_dir, &backup_dir)
            .map_err(|e| format!("Failed preparing existing ACP install backup: {e}"))?;
    }
    if let Err(err) = fs::rename(staging_install_dir, install_dir) {
        if had_existing {
            let _ = fs::rename(&backup_dir, install_dir);
        }
        return Err(format!("Failed publishing staged ACP install: {err}"));
    }
    if had_existing {
        let _ = fs::remove_dir_all(&backup_dir);
    }
    Ok(())
}

pub fn remove_acp_registry_install_dir(install_dir: &Path) {
    for delay_ms in REMOVE_RETRY_DELAYS_MS {
        if delay_ms > 0 {
            std::thread::sleep(Duration::from_millis(delay_ms));
        }
        match fs::remove_dir_all(install_dir) {
            Ok(()) => return,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Err(_) => {}
        }
    }

    let Some(parent) = install_dir.parent() else {
        return;
    };
    let base = install_dir
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("agent");
    let seq = PENDING_DELETE_SEQ.fetch_add(1, Ordering::Relaxed);
    let pending_dir = parent.join(format!(
        "{PENDING_DELETE_PREFIX}{base}-{}-{seq}",
        std::process::id()
    ));
    if fs::rename(install_dir, &pending_dir).is_ok() {
        let _ = fs::remove_dir_all(&pending_dir);
    }
}

pub fn prune_acp_registry_pending_deletes(base_dir: &Path) {
    sweep_pending_deletes(&install_root(base_dir), 2);
}

fn sweep_pending_deletes(dir: &Path, depth: usize) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if let Some(name) = entry.file_name().to_str()
            && name.starts_with(PENDING_DELETE_PREFIX)
        {
            let _ = fs::remove_dir_all(&path);
            continue;
        }
        if depth > 0 && path.is_dir() {
            sweep_pending_deletes(&path, depth - 1);
        }
    }
}

pub(crate) fn cache_acp_registry_icon(
    http_agent: &ureq::Agent,
    icon_url: &str,
    agent_id: &str,
    icons_dir: &Path,
) -> String {
    if !is_remote_icon_url(icon_url) {
        return icon_url.to_owned();
    }

    let mut index = read_icon_index(icons_dir);
    let file_name = icon_file_name(agent_id, icon_url);
    let file_path = icons_dir.join(&file_name);

    if index.get(agent_id).and_then(Value::as_str) == Some(icon_url) && file_path.exists() {
        normalize_svg_for_mask(&file_path);
        return to_local_file_url(&file_path);
    }

    if fs::create_dir_all(icons_dir).is_err() {
        return icon_url.to_owned();
    }

    if download_asset(http_agent, icon_url, &file_path, None, MAX_ICON_BYTES).is_err() {
        return icon_url.to_owned();
    }
    normalize_svg_for_mask(&file_path);
    index.insert(agent_id.to_owned(), json!(icon_url));
    let _ = write_icon_index(icons_dir, &index);
    to_local_file_url(&file_path)
}

fn download_asset(
    http_agent: &ureq::Agent,
    url: &str,
    dest_path: &Path,
    expected_sha256: Option<&str>,
    max_bytes: u64,
) -> Result<(u64, String), String> {
    #[cfg(test)]
    if url.starts_with("http://127.0.0.1:") {
        use sha2::{Digest, Sha256};
        let resp = http_agent
            .get(url)
            .call()
            .map_err(|_| "download-failed".to_owned())?;
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            return Err(format!("http-error:{status}"));
        }
        let mut bytes = Vec::new();
        resp.into_body()
            .as_reader()
            .take(max_bytes)
            .read_to_end(&mut bytes)
            .map_err(|_| "download-failed".to_owned())?;
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let actual: String = hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if let Some(expected) = expected_sha256
            && !actual.eq_ignore_ascii_case(expected)
        {
            return Err("sha256-mismatch".to_owned());
        }
        write_atomic_bytes(dest_path, &bytes)?;
        return Ok((bytes.len() as u64, actual));
    }
    let _ = http_agent;
    download_verified(url, dest_path, expected_sha256, max_bytes, |_, _| {}, None)
}

fn is_remote_icon_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

fn icon_file_name(agent_id: &str, url: &str) -> String {
    let safe_id = agent_id.replace(':', "_");
    let ext = Url::parse(url)
        .ok()
        .and_then(|u| {
            Path::new(u.path())
                .extension()
                .and_then(|s| s.to_str())
                .map(|s| s.to_ascii_lowercase())
        })
        .filter(|e| e == "png")
        .map_or(".svg", |_| ".png");
    format!("{safe_id}{ext}")
}

fn normalize_svg_for_mask(path: &Path) {
    if path.extension().and_then(|s| s.to_str()) != Some("svg") {
        return;
    }
    let Ok(raw) = fs::read_to_string(path) else {
        return;
    };
    if !raw.to_ascii_lowercase().contains("currentcolor") {
        return;
    }
    let mut normalized = String::with_capacity(raw.len());
    let lower = raw.to_ascii_lowercase();
    let needle = "currentcolor";
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find(needle) {
        normalized.push_str(&raw[cursor..cursor + rel]);
        normalized.push_str("#000");
        cursor += rel + needle.len();
    }
    normalized.push_str(&raw[cursor..]);
    let _ = fs::write(path, normalized);
}

fn icon_index_path(icons_dir: &Path) -> PathBuf {
    icons_dir.join(ICON_INDEX_FILENAME)
}

fn read_icon_index(icons_dir: &Path) -> Map<String, Value> {
    let Ok(raw) = fs::read_to_string(icon_index_path(icons_dir)) else {
        return Map::new();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return Map::new();
    };
    if val.get("version").and_then(Value::as_u64) != Some(ICON_INDEX_VERSION) {
        return Map::new();
    }
    val.get("entries")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn write_icon_index(icons_dir: &Path, entries: &Map<String, Value>) -> Result<(), String> {
    let doc = json!({
        "version": ICON_INDEX_VERSION,
        "entries": entries,
    });
    let encoded = serde_json::to_vec(&doc).map_err(|e| e.to_string())?;
    write_atomic_bytes(&icon_index_path(icons_dir), &encoded)
}

pub(crate) fn to_local_file_url(path: &Path) -> String {
    let normalized = path.to_string_lossy().replace('\\', "/");
    let rooted = if normalized.starts_with('/') {
        normalized
    } else {
        format!("/{normalized}")
    };
    let mut encoded = String::with_capacity(rooted.len() + 16);
    for (idx, segment) in rooted.split('/').enumerate() {
        if idx > 0 {
            encoded.push('/');
        }
        encoded.push_str(&encode_uri_component_segment(segment));
    }
    format!("poracode-local://local{encoded}")
}

fn encode_uri_component_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for b in seg.bytes() {
        match b {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')'
            | b':' => out.push(b as char),
            _ => {
                out.push('%');
                out.push_str(&format!("{b:02X}"));
            }
        }
    }
    out
}

fn build_non_sensitive_env(env: Option<&Map<String, Value>>) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(map) = env else {
        return out;
    };
    for (k, v) in map {
        if let Some(s) = v.as_str() {
            out.insert(k.clone(), json!({ "value": s, "sensitive": false }));
        }
    }
    out
}

fn merge_registry_instance(built: &Value, existing_opt: Option<&Value>) -> Value {
    let Some(existing) = existing_opt else {
        return built.clone();
    };
    let Some(built_obj) = built.as_object() else {
        return built.clone();
    };

    let mut command_env_names: BTreeSet<String> = BTreeSet::new();
    collect_command_env_names(built.get("config"), &mut command_env_names);
    collect_command_env_names(existing.get("config"), &mut command_env_names);

    let mut merged_env = built
        .get("environment")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(existing_env) = existing.get("environment").and_then(Value::as_object) {
        for (k, v) in existing_env {
            let is_sensitive = v.get("sensitive").and_then(Value::as_bool) == Some(true);
            if is_sensitive || (!command_env_names.contains(k) && !merged_env.contains_key(k)) {
                merged_env.insert(k.clone(), v.clone());
            }
        }
    }

    let mut next = built_obj.clone();
    if let Some(built_cfg) = built.get("config").and_then(Value::as_object)
        && let Some(built_env_cmds) = built_cfg
            .get("environmentCommands")
            .and_then(Value::as_object)
    {
        let existing_cfg = existing.get("config").and_then(Value::as_object);
        let existing_env_cmds = existing_cfg
            .and_then(|c| c.get("environmentCommands"))
            .and_then(Value::as_object);

        let legacy_native = if existing_env_cmds.is_none() {
            existing_cfg.and_then(|ec| {
                ec.get("binary").and_then(Value::as_str).map(|bin| {
                    let mut m = Map::new();
                    m.insert("binary".to_owned(), json!(bin));
                    if let Some(a) = ec.get("args") {
                        m.insert("args".to_owned(), a.clone());
                    }
                    if let Some(e) = ec.get("env") {
                        m.insert("env".to_owned(), e.clone());
                    }
                    if let Some(v) = existing.get("version") {
                        m.insert("version".to_owned(), v.clone());
                    }
                    Value::Object(m)
                })
            })
        } else {
            None
        };

        let native = built_env_cmds
            .get("native")
            .cloned()
            .or_else(|| existing_env_cmds.and_then(|m| m.get("native")).cloned())
            .or(legacy_native);

        let mut wsl = existing_env_cmds
            .and_then(|m| m.get("wsl"))
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if let Some(built_wsl) = built_env_cmds.get("wsl").and_then(Value::as_object) {
            for (k, v) in built_wsl {
                wsl.insert(k.clone(), v.clone());
            }
        }

        let primary = native
            .as_ref()
            .or_else(|| wsl.values().next())
            .and_then(Value::as_object);

        let mut merged_cfg = built_cfg.clone();
        if let Some(p) = primary {
            if let Some(bin) = p.get("binary") {
                merged_cfg.insert("binary".to_owned(), bin.clone());
            }
            if let Some(args) = p.get("args") {
                merged_cfg.insert("args".to_owned(), args.clone());
            }
        }
        let mut next_env_cmds = Map::new();
        if let Some(n) = native {
            next_env_cmds.insert("native".to_owned(), n);
        }
        if !wsl.is_empty() {
            next_env_cmds.insert("wsl".to_owned(), Value::Object(wsl));
        }
        merged_cfg.insert(
            "environmentCommands".to_owned(),
            Value::Object(next_env_cmds),
        );
        next.insert("config".to_owned(), Value::Object(merged_cfg));
    }

    if merged_env.is_empty() {
        next.remove("environment");
    } else {
        next.insert("environment".to_owned(), Value::Object(merged_env));
    }

    if let Some(ack) = existing.get("authAcknowledged") {
        next.insert("authAcknowledged".to_owned(), ack.clone());
    }

    Value::Object(next)
}

fn collect_command_env_names(config: Option<&Value>, out: &mut BTreeSet<String>) {
    let Some(env_cmds) = config
        .and_then(|c| c.get("environmentCommands"))
        .and_then(Value::as_object)
    else {
        return;
    };
    if let Some(native_env) = env_cmds
        .get("native")
        .and_then(|n| n.get("env"))
        .and_then(Value::as_object)
    {
        for k in native_env.keys() {
            out.insert(k.clone());
        }
    }
    if let Some(wsl) = env_cmds.get("wsl").and_then(Value::as_object) {
        for entry in wsl.values() {
            if let Some(env_map) = entry.get("env").and_then(Value::as_object) {
                for k in env_map.keys() {
                    out.insert(k.clone());
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn build_install_record(
    agent_id: &str,
    name: &str,
    version: &str,
    icon: Option<&str>,
    adapter_kind: &str,
    install_kind: &str,
    target: &InstallTarget,
    target_name: &str,
    previous: Option<&Value>,
) -> Value {
    let now = iso_now();
    let prev_installations = previous
        .and_then(|p| p.get("installations"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let installation = json!({
        "version": version,
        "target": target_name,
        "installedAt": now,
        "layoutVersion": ACP_REGISTRY_INSTALL_LAYOUT_VERSION,
    });

    let mut next_installations = prev_installations;
    match target {
        InstallTarget::Native => {
            next_installations.insert("native".to_owned(), installation);
        }
        InstallTarget::Wsl { distro } => {
            let mut wsl_map = next_installations
                .get("wsl")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            wsl_map.insert(distro.clone(), installation);
            next_installations.insert("wsl".to_owned(), Value::Object(wsl_map));
        }
    }

    let mut obj = Map::new();
    obj.insert("id".to_owned(), json!(agent_id));
    obj.insert("name".to_owned(), json!(name));
    obj.insert("version".to_owned(), json!(version));
    if let Some(ic) = icon {
        obj.insert("icon".to_owned(), json!(ic));
    }
    obj.insert("installedAt".to_owned(), json!(now));
    obj.insert("adapterKind".to_owned(), json!(adapter_kind));
    obj.insert("installKind".to_owned(), json!(install_kind));
    obj.insert(
        "installations".to_owned(),
        Value::Object(next_installations),
    );
    Value::Object(obj)
}

fn existing_command_for_target(
    existing_instance: Option<&Value>,
    target: &InstallTarget,
) -> Option<String> {
    let cfg = existing_instance?.get("config")?;
    match target {
        InstallTarget::Wsl { distro } => cfg
            .pointer(&format!("/environmentCommands/wsl/{distro}/binary"))
            .or_else(|| cfg.get("binary"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        InstallTarget::Native => cfg
            .pointer("/environmentCommands/native/binary")
            .or_else(|| cfg.get("binary"))
            .and_then(Value::as_str)
            .map(str::to_owned),
    }
}

fn warm_registry_install(
    ctx: &AcpRegistryContext<'_>,
    agent: &Value,
    agent_id: &str,
    instance: &Value,
    target: &InstallTarget,
) -> bool {
    if let Some(npx) = agent
        .pointer("/distribution/npx")
        .and_then(Value::as_object)
    {
        prefetch_npx_distribution(ctx.search_path_override, agent_id, npx);
    }
    // The probe runs the installed agent.
    if *target != InstallTarget::Native || ctx.launch_guard.refuses() {
        return false;
    }

    let Some(binary) = instance.pointer("/config/binary").and_then(Value::as_str) else {
        return false;
    };
    let args: Vec<String> = instance
        .pointer("/config/args")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let probe_inst = ConfiguredAgentInstance {
        id: agent_id.to_owned(),
        kind: format!("acp-generic:{agent_id}"),
        driver: "acp-generic".to_owned(),
        label: instance
            .get("label")
            .and_then(Value::as_str)
            .unwrap_or(agent_id)
            .to_owned(),
        binary: Some(binary.to_owned()),
        args,
        ..ConfiguredAgentInstance::default()
    };
    let probe = probe_acp_generic_instance(&probe_inst, REGISTRY_INSTALL_PROBE_TIMEOUT);
    probe.get("models").is_some()
}

fn prefetch_npx_distribution(
    search_path_override: Option<&[PathBuf]>,
    agent_id: &str,
    dist: &Map<String, Value>,
) {
    let Some(npx_bin) = resolve_binary_with_search("npx", search_path_override) else {
        return;
    };
    let Some(pkg) = dist.get("package").and_then(Value::as_str) else {
        return;
    };
    let raw_args: Vec<String> = dist
        .get("args")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let rewritten = apply_npx_args_override(agent_id, raw_args);

    let mut args = vec!["-y".to_owned(), pkg.to_owned()];
    if rewritten.first().map(String::as_str) == Some("exec") {
        args.push("exec".to_owned());
        args.push("--help".to_owned());
    } else if !rewritten.is_empty() {
        args.extend(rewritten);
        args.push("--help".to_owned());
    } else {
        args.push("--help".to_owned());
    }
    let build_cmd = || {
        let mut cmd = command_for_binary(&npx_bin, &args);
        if let Some(env_map) = dist.get("env").and_then(Value::as_object) {
            for (k, v) in env_map {
                if let Some(s) = v.as_str() {
                    cmd.env(k, s);
                }
            }
        }
        cmd
    };
    if let Ok(out) = run_command_with_timeout(build_cmd(), NPX_PREFETCH_TIMEOUT)
        && !out.status.success()
        && is_npx_cache_corruption_error(&String::from_utf8_lossy(&out.stderr))
    {
        clear_npx_execution_cache();
        let _ = run_command_with_timeout(build_cmd(), NPX_PREFETCH_TIMEOUT);
    }
}

fn is_npx_cache_corruption_error(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    (lower.contains("npm-cache/_npx") || lower.contains("npm-cache\\_npx"))
        && (lower.contains("enoent") || lower.contains("could not read package.json"))
}

fn clear_npx_execution_cache() {
    let base = env::var_os("LOCALAPPDATA")
        .or_else(|| env::var_os("APPDATA"))
        .or_else(|| env::var_os("HOME"))
        .or_else(|| env::var_os("USERPROFILE"));
    if let Some(root) = base {
        let _ = fs::remove_dir_all(PathBuf::from(root).join("npm-cache").join("_npx"));
    }
}

fn has_auto_install_opt_out(settings: &Value, agent_id: &str) -> bool {
    settings
        .get("acpRegistryAutoInstallOptOuts")
        .and_then(Value::as_array)
        .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some(agent_id)))
}

fn installed_list_from_settings(settings: &Value) -> Vec<Value> {
    settings
        .get("acpRegistryInstalledAgents")
        .and_then(Value::as_object)
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default()
}

/// Record that this host signed an instance in or out. ACP has no signed-in
/// query, so status reads trust the last successful `authenticate`.
pub(super) fn set_auth_acknowledged(
    ctx: &AcpRegistryContext<'_>,
    instance_id: &str,
    distro: Option<&str>,
    acknowledged: bool,
) -> Result<(), String> {
    commit_settings_with_retry(ctx, |latest| {
        let mut instances = latest["agentInstances"]
            .as_object()
            .cloned()
            .unwrap_or_default();
        let Some(instance) = instances
            .get_mut(instance_id)
            .and_then(Value::as_object_mut)
        else {
            return Ok(json!({}));
        };
        let mut record = instance
            .remove("authAcknowledged")
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        match distro {
            None if acknowledged => {
                record.insert("native".to_owned(), Value::Bool(true));
            }
            None => {
                record.remove("native");
            }
            Some(distro) => {
                let mut wsl = record
                    .remove("wsl")
                    .and_then(|value| value.as_object().cloned())
                    .unwrap_or_default();
                if acknowledged {
                    wsl.insert(distro.to_owned(), Value::Bool(true));
                } else {
                    wsl.remove(distro);
                }
                if !wsl.is_empty() {
                    record.insert("wsl".to_owned(), Value::Object(wsl));
                }
            }
        }
        if !record.is_empty() {
            instance.insert("authAcknowledged".to_owned(), Value::Object(record));
        }
        Ok(json!({ "agentInstances": instances }))
    })?;
    Ok(())
}

fn commit_settings_with_retry<F>(
    ctx: &AcpRegistryContext<'_>,
    mut build_patch: F,
) -> Result<Vec<Value>, String>
where
    F: FnMut(&Value) -> Result<Value, String>,
{
    for attempt in 0..6 {
        let (snapshot, version) = read_compat_shared_object(ctx.settings, Some(ctx.db))?;
        let patch = build_patch(&snapshot)?;
        match write_compat_settings_patch(
            ctx.settings,
            Some(ctx.db),
            ctx.events,
            &patch,
            Some(version),
            false,
            false,
        ) {
            Ok((merged, _new_version)) => return Ok(installed_list_from_settings(&merged)),
            Err(CompatSettingsWriteError::Conflict { .. }) if attempt < 5 => continue,
            Err(CompatSettingsWriteError::Conflict { current_version }) => {
                return Err(format!("Settings conflict at version {current_version}"));
            }
            Err(CompatSettingsWriteError::ForbiddenSettingKey(k)) => {
                return Err(format!("Forbidden settings key: {k}"));
            }
            Err(CompatSettingsWriteError::Forbidden { message, .. })
            | Err(CompatSettingsWriteError::Invalid(message)) => return Err(message),
            Err(CompatSettingsWriteError::Failure { message, .. }) => {
                return Err(message.to_owned());
            }
        }
    }
    Err("Settings conflict persisted after retries".to_owned())
}

fn write_atomic_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension(format!("tmp-{}", Uuid::new_v4()));
    {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        file.write_all(bytes).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
    }
    crate::private_file::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

#[cfg(windows)]
fn resolve_wsl_home(distro: &str) -> Option<String> {
    run_wsl_command(distro, &["sh", "-lc", "printf %s \"$HOME\""])
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| s.starts_with('/'))
}

#[cfg(windows)]
fn chmod_wsl_install_dir(distro: &str, linux_dir: &str, agent_name: &str) -> Result<(), String> {
    run_wsl_command(distro, &["chmod", "-R", "755", linux_dir])
        .map(|_| ())
        .map_err(|_| format!("Unable to mark {agent_name} executable in WSL"))
}

#[cfg(windows)]
fn run_wsl_command(distro: &str, exec_args: &[&str]) -> Result<String, String> {
    let mut cmd = hidden_command("wsl.exe");
    cmd.args(["-d", distro, "--exec"]);
    cmd.args(exec_args);
    let out = cmd
        .output()
        .map_err(|e| format!("Failed invoking wsl.exe for {distro}: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "wsl.exe {distro} exited with error: {}",
            stderr.trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::socket::PrivateClone as _;
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use sha2::{Digest, Sha256};
    use std::io::{BufRead, BufReader};
    use std::net::{SocketAddr, TcpListener, TcpStream};
    use std::sync::atomic::AtomicBool;
    use std::thread;

    struct MockHttpServer {
        addr: SocketAddr,
        stop: Arc<AtomicBool>,
        handle: Option<thread::JoinHandle<()>>,
    }

    impl MockHttpServer {
        fn start<F>(handler: F) -> Self
        where
            F: Fn(&str) -> (u16, &'static str, Vec<u8>) + Send + Sync + 'static,
        {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock http");
            let addr = listener.local_addr().expect("local_addr");
            let stop = Arc::new(AtomicBool::new(false));
            let stop_flag = Arc::clone(&stop);
            let handler = Arc::new(handler);
            let handle = thread::spawn(move || {
                while !stop_flag.load(Ordering::Acquire) {
                    let Ok((mut stream, _)) = listener.accept() else {
                        break;
                    };
                    if stop_flag.load(Ordering::Acquire) {
                        break;
                    }
                    let mut reader = BufReader::new(stream.try_clone_private().expect("clone"));
                    let mut req_line = String::new();
                    let _ = reader.read_line(&mut req_line);
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).unwrap_or(0) == 0
                            || line == "\r\n"
                            || line == "\n"
                        {
                            break;
                        }
                    }
                    let path = req_line.split_whitespace().nth(1).unwrap_or("/");
                    let (status, ctype, body) = handler(path);
                    let header = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(&body);
                    let _ = stream.flush();
                }
            });
            Self {
                addr,
                stop,
                handle: Some(handle),
            }
        }

        fn url(&self, path: &str) -> String {
            format!("http://{}{path}", self.addr)
        }
    }

    impl Drop for MockHttpServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            let _ = TcpStream::connect(self.addr);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(bytes);
        let d = h.finalize();
        d.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn build_tar_gz(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let enc = GzEncoder::new(Vec::new(), Compression::default());
        let mut builder = tar::Builder::new(enc);
        for (name, data) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            builder
                .append_data(&mut header, *name, *data)
                .expect("append tar entry");
        }
        let enc = builder.into_inner().expect("finish tar");
        enc.finish().expect("finish gzip")
    }

    fn make_ctx<'a>(
        dir: &'a tempfile::TempDir,
        db: &'a EmbeddedDb,
        settings: Option<&'a SettingsAuthority>,
        events: &'a EventBus,
        http_agent: &'a ureq::Agent,
        registry_url: &'a str,
    ) -> AcpRegistryContext<'a> {
        AcpRegistryContext {
            base_dir: dir.path(),
            db,
            settings,
            events,
            http_agent,
            registry_url,
            search_path_override: None,
            skip_warm_probe: true,
            launch_guard: crate::native_supervisor::launch_guard::LaunchGuard::default(),
            close_sessions: None,
        }
    }

    #[test]
    fn a_refused_install_probe_does_not_run_the_agent() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
        let events = EventBus::new();
        let http_agent: ureq::Agent = ureq::Agent::config_builder().build().into();
        let mut ctx = make_ctx(&dir, &db, None, &events, &http_agent, "http://127.0.0.1:9");
        ctx.skip_warm_probe = false;
        ctx.launch_guard = crate::native_supervisor::launch_guard::LaunchGuard::REFUSE;
        let marker = dir.path().join("started");
        #[cfg(windows)]
        let (name, body) = ("agent.cmd", "@echo off\r\necho 1 > \"%~dp0started\"\r\n");
        #[cfg(unix)]
        let (name, body) = (
            "agent.sh",
            "#!/bin/sh\necho 1 > \"$(dirname \"$0\")/started\"\n",
        );
        let binary = dir.path().join(name);
        #[cfg(windows)]
        fs::write(&binary, body).expect("fake agent");
        #[cfg(unix)]
        crate::test_script::write_executable(&binary, body);
        let instance = json!({ "config": { "binary": binary } });

        let probed =
            warm_registry_install(&ctx, &json!({}), "fake", &instance, &InstallTarget::Native);
        assert!(!probed);
        assert!(!marker.exists(), "the agent was started");
    }

    #[test]
    fn binary_install_sha256_verification_icon_cache_auth_and_remove() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
        let settings = SettingsAuthority::open(dir.path()).expect("settings authority");
        let events = EventBus::new();
        let http_agent: ureq::Agent = ureq::Agent::config_builder().build().into();

        // Provision headless secret key for setAcpRegistryAgentAuth sealing.
        fs::write(
            dir.path().join("secret-key.headless"),
            STANDARD.encode([7u8; 32]),
        )
        .expect("write secret key");

        let bin_name = if cfg!(windows) {
            "mock-acp.cmd"
        } else {
            "mock-acp"
        };
        let tar_bytes = build_tar_gz(&[(bin_name, b"echo mock-acp\n")]);
        let tar_sha = sha256_hex(&tar_bytes);
        let native_target = binary_target_for_install(&InstallTarget::Native).expect("target");
        let svg_icon =
            br#"<svg xmlns="http://www.w3.org/2000/svg"><path fill="currentColor"/></svg>"#;

        let tar_clone = tar_bytes.clone();
        let tar_sha_clone = tar_sha.clone();
        let target_clone = native_target.clone();
        let server = MockHttpServer::start(move |path| match path {
            "/registry.json" => {
                let archive_url = "REPLACE_ARCHIVE".to_owned();
                let icon_url = "REPLACE_ICON".to_owned();
                let _ = (archive_url, icon_url);
                (404, "text/plain", b"unused".to_vec())
            }
            "/agent.tar.gz" => (200, "application/gzip", tar_clone.clone()),
            "/icon.svg" => (200, "image/svg+xml", svg_icon.to_vec()),
            _ => (404, "text/plain", b"not found".to_vec()),
        });

        let reg_payload = json!({
            "version": "1.0.0",
            "agents": [
                {
                    "id": "cursor",
                    "name": "Cursor Retired",
                    "version": "1.0.0",
                    "distribution": {}
                },
                {
                    "id": "acme-acp",
                    "name": "Acme ACP",
                    "version": "2.3.4",
                    "icon": server.url("/icon.svg"),
                    "distribution": {
                        "binary": {
                            target_clone: {
                                "archive": server.url("/agent.tar.gz"),
                                "cmd": format!("./{bin_name}"),
                                "sha256": tar_sha_clone,
                                "args": ["--acp"]
                            }
                        }
                    }
                }
            ]
        });
        let reg_body = serde_json::to_vec(&reg_payload).expect("serialize");
        let reg_body_bad_sha = serde_json::to_vec(&json!({
            "version": "1.0.0",
            "agents": [{
                "id": "bad-sha-acp",
                "name": "Bad Sha ACP",
                "version": "1.0.0",
                "distribution": {
                    "binary": {
                        native_target: {
                            "archive": server.url("/agent.tar.gz"),
                            "cmd": bin_name,
                            "sha256": "0".repeat(64)
                        }
                    }
                }
            }]
        }))
        .expect("serialize bad sha");

        let tar_clone2 = tar_bytes.clone();
        let reg_server = MockHttpServer::start(move |path| match path {
            "/registry.json" => (200, "application/json", reg_body.clone()),
            "/bad-sha.json" => (200, "application/json", reg_body_bad_sha.clone()),
            "/agent.tar.gz" => (200, "application/gzip", tar_clone2.clone()),
            _ => (404, "text/plain", b"not found".to_vec()),
        });

        let reg_url = reg_server.url("/registry.json");
        let ctx = make_ctx(&dir, &db, Some(&settings), &events, &http_agent, &reg_url);

        // Retired agents filtered on list and rejected on install.
        let listed = list_registry(&ctx).expect("list");
        let arr = listed["agents"].as_array().expect("agents array");
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["id"], "acme-acp");
        assert!(install_agent(&ctx, &json!({ "agentId": "cursor" })).is_err());

        // Install valid binary agent + verify icon cache & SettingsAuthority state.
        let res = install_agent(&ctx, &json!({ "agentId": "acme-acp" })).expect("install acme-acp");
        let installed = res["installed"].as_array().expect("installed array");
        assert_eq!(installed.len(), 1);
        assert_eq!(installed[0]["id"], "acme-acp");
        assert_eq!(
            installed[0]["installations"]["native"]["layoutVersion"],
            ACP_REGISTRY_INSTALL_LAYOUT_VERSION
        );
        let icon_url = installed[0]["icon"].as_str().expect("cached icon url");
        assert!(icon_url.starts_with("poracode-local://local"));

        let cached_svg =
            fs::read_to_string(icons_dir(dir.path()).join("acme-acp.svg")).expect("svg");
        assert!(cached_svg.contains("fill=\"#000\""));
        assert!(!cached_svg.to_ascii_lowercase().contains("currentcolor"));

        let index_json: Value = serde_json::from_str(
            &fs::read_to_string(icons_dir(dir.path()).join(ICON_INDEX_FILENAME))
                .expect("icon-index"),
        )
        .expect("parse icon-index");
        assert_eq!(index_json["version"], 1);
        assert_eq!(index_json["entries"]["acme-acp"], server.url("/icon.svg"));

        let extracted_cmd = install_root(dir.path())
            .join("acme-acp")
            .join("2.3.4")
            .join("bin")
            .join(bin_name);
        assert!(extracted_cmd.exists());

        // Auth sealing works with both "environment" and iOS fallback "auth".
        set_agent_auth(
            &ctx,
            &json!({ "agentId": "acme-acp", "environment": { "API_KEY": "secret-123" } }),
        )
        .expect("set auth via environment");
        set_agent_auth(
            &ctx,
            &json!({ "agentId": "acme-acp", "auth": { "ORG_TOKEN": "tok-456" } }),
        )
        .expect("set auth via fallback key");

        let (stored, _) = read_compat_shared_object(Some(&settings), Some(&db)).expect("settings");
        let sealed_api = stored["agentInstances"]["acme-acp"]["environment"]["API_KEY"]["value"]
            .as_str()
            .expect("sealed api");
        assert!(sealed_api.starts_with(SECRET_PREFIX));
        let store = UsageSecretStore::new(dir.path().to_path_buf());
        assert_eq!(
            store.decrypt_value(sealed_api).expect("decrypt"),
            "secret-123"
        );
        let sealed_org = stored["agentInstances"]["acme-acp"]["environment"]["ORG_TOKEN"]["value"]
            .as_str()
            .expect("sealed org");
        assert_eq!(store.decrypt_value(sealed_org).expect("decrypt"), "tok-456");

        // Verify mismatched SHA-256 refuses install.
        let bad_url = reg_server.url("/bad-sha.json");
        let bad_ctx = make_ctx(&dir, &db, Some(&settings), &events, &http_agent, &bad_url);
        let err = install_agent(&bad_ctx, &json!({ "agentId": "bad-sha-acp" }))
            .expect_err("sha mismatch must fail");
        assert!(err.contains("SHA-256 mismatch"), "unexpected err: {err}");

        // Remove cleans install dir, instance map, and records auto-install opt-out.
        let removed = remove_agent(&ctx, &json!({ "agentId": "acme-acp" })).expect("remove");
        assert_eq!(removed["installed"].as_array().expect("arr").len(), 0);
        assert!(!agent_install_dir(dir.path(), "acme-acp").exists());
        let (after_rm, _) =
            read_compat_shared_object(Some(&settings), Some(&db)).expect("after rm");
        assert!(after_rm["agentInstances"].get("acme-acp").is_none());
        assert_eq!(after_rm["acpRegistryAutoInstallOptOuts"][0], "acme-acp");
    }

    #[test]
    fn rejects_zip_slip_in_tar_gz_and_zip_central_directory() {
        let dir = tempfile::tempdir().expect("tempdir");

        // Build raw tar header directly so `tar::Builder::append_data` doesn't
        // block our test fixture before our extractor inspects it.
        let gz_path = dir.path().join("evil.tar.gz");
        {
            let mut raw = Vec::new();
            let mut hdr = tar::Header::new_gnu();
            let payload = b"evil";
            hdr.set_size(payload.len() as u64);
            hdr.set_mode(0o644);
            let name_bytes = b"../../evil.txt";
            let hdr_bytes = hdr.as_mut_bytes();
            hdr_bytes[..name_bytes.len()].copy_from_slice(name_bytes);
            hdr.set_cksum();
            raw.extend_from_slice(hdr.as_bytes());
            raw.extend_from_slice(payload);
            raw.resize(raw.len() + (512 - payload.len()), 0);
            raw.resize(raw.len() + 1024, 0);
            let mut enc = GzEncoder::new(Vec::new(), Compression::default());
            enc.write_all(&raw).expect("gz write");
            fs::write(&gz_path, enc.finish().expect("gz finish")).expect("write evil tgz");
        }
        let dest = dir.path().join("extract-tar");
        let tar_err = extract_archive(&gz_path, &dest).expect_err("must reject tar traversal");
        assert!(tar_err.contains("traversal"), "err: {tar_err}");
        assert!(!dir.path().join("evil.txt").exists());

        // Minimal ZIP Central Directory + EOCD containing `../escape.exe`.
        let zip_path = dir.path().join("evil.zip");
        let name = b"../escape.exe";
        let mut cd = Vec::new();
        cd.extend_from_slice(b"PK\x01\x02");
        cd.extend_from_slice(&[0u8; 24]);
        cd.extend_from_slice(&(name.len() as u16).to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&[0u8; 12]);
        cd.extend_from_slice(name);
        let cd_size = cd.len() as u32;

        let mut zip_bytes = cd;
        zip_bytes.extend_from_slice(b"PK\x05\x06");
        zip_bytes.extend_from_slice(&[0u8; 4]);
        zip_bytes.extend_from_slice(&1u16.to_le_bytes());
        zip_bytes.extend_from_slice(&1u16.to_le_bytes());
        zip_bytes.extend_from_slice(&cd_size.to_le_bytes());
        zip_bytes.extend_from_slice(&0u32.to_le_bytes());
        zip_bytes.extend_from_slice(&0u16.to_le_bytes());
        fs::write(&zip_path, &zip_bytes).expect("write evil zip");

        let zip_err = extract_archive(&zip_path, &dir.path().join("extract-zip"))
            .expect_err("must reject zip slip");
        assert!(zip_err.contains("traversal"), "err: {zip_err}");
    }

    #[test]
    fn install_components_reject_escape_and_reserved_names() {
        for value in [
            "",
            ".",
            "..",
            "../outside",
            "a/b",
            "a\\b",
            "/tmp",
            "C:\\outside",
            "CON",
            "nul.txt",
            "a.",
            "a\0b",
        ] {
            assert!(validate_install_component(value).is_err(), "{value:?}");
        }
        for value in ["factory-droid", "acme_acp", "2.3.4-beta+1"] {
            assert!(validate_install_component(value).is_ok(), "{value:?}");
        }
    }

    #[test]
    fn agent_install_dir_stays_under_registry() {
        let root = tempfile::tempdir().expect("isolated root");
        let sentinel = root.path().join("sentinel");
        fs::create_dir(&sentinel).expect("sentinel");
        assert!(checked_agent_install_dir(root.path(), "../sentinel").is_err());
        assert!(checked_agent_install_dir(root.path(), sentinel.to_str().expect("path")).is_err());
        assert_eq!(
            checked_agent_install_dir(root.path(), "acme-acp").expect("safe"),
            install_root(root.path()).join("acme-acp")
        );
        assert!(sentinel.is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn agent_install_dir_rejects_symlinked_registry() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().expect("isolated root");
        let outside = root.path().join("outside");
        fs::create_dir(&outside).expect("outside");
        symlink(&outside, install_root(root.path())).expect("registry link");
        assert!(checked_agent_install_dir(root.path(), "acme-acp").is_err());
        assert!(outside.is_dir());
    }

    #[test]
    fn rewrites_npx_args_from_provider_policy() {
        let out = apply_npx_args_override(
            "factory-droid",
            vec!["--output-format".into(), "acp-daemon".into()],
        );
        assert_eq!(out, vec!["--output-format", "acp"]);
    }
}
