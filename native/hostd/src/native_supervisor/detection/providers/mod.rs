//! Per-provider detection, model probing, capability formatting, and instance
//! discovery (`agentInstances` profiles + `acp-generic:*`).

pub mod acp_providers;
pub mod antigravity;
pub mod claude;
mod claude_context_windows;
mod claude_profile_capabilities;
pub mod cli_providers;
pub mod codex;
mod codex_commands;
mod commandcode_update;
pub(in crate::native_supervisor) mod devin_models;
pub mod opencode;

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Map, Value};

use crate::native_supervisor::detection::binary::resolve_binary_with_search;
use crate::native_supervisor::detection::capabilities::ProviderStatusOverlay;
use crate::native_supervisor::detection_usage::{AgentDetectionSpec, find_detection_spec};
use crate::native_supervisor::sessions::effective_agent_settings;
use crate::native_supervisor::wsl_launch::WslTarget;

/// A CLI that is not simply the first matching command on `PATH`.
pub(crate) struct ManagedInstall {
    /// Picks among the installs on this machine.
    pub(crate) resolve: fn(Option<&[PathBuf]>) -> Option<InstalledExecutable>,
    /// Install locations under a WSL distribution's home that win over `PATH`.
    pub(crate) wsl_home: &'static [&'static str],
}

pub(crate) struct InstalledExecutable {
    pub(crate) path: PathBuf,
    /// Why a launch must not run it. Detection still reports the install.
    pub(crate) refusal: Option<&'static str>,
}

pub(crate) fn managed_install(kind: &str) -> Option<&'static ManagedInstall> {
    match kind {
        "opencode" => Some(&opencode::INSTALL),
        _ => None,
    }
}

/// The executable detection reports for a provider on this machine.
pub(crate) fn detected_executable(
    spec: &AgentDetectionSpec,
    custom_dirs: Option<&[PathBuf]>,
) -> Option<PathBuf> {
    match managed_install(spec.kind) {
        Some(install) => (install.resolve)(custom_dirs).map(|found| found.path),
        None => spec
            .binaries
            .iter()
            .find_map(|name| resolve_binary_with_search(name, custom_dirs)),
    }
}

/// What a launch of `kind` runs for `command`. A provider's own command name
/// becomes the executable detection resolves, so chat, terminal and utility
/// runs use the install the app shows. Any other command is kept.
pub(crate) fn launch_command(
    kind: &str,
    command: &str,
    wsl: Option<&WslTarget>,
) -> Result<String, String> {
    let kept = || command.to_owned();
    let Some(spec) = find_detection_spec(kind).filter(|spec| spec.binaries.contains(&command))
    else {
        return Ok(kept());
    };
    let install = managed_install(spec.kind);
    if let Some(target) = wsl {
        // Inside a distribution the launch looks the name up itself.
        let managed = install.map(|install| target.home_executable(install.wsl_home));
        return Ok(managed.transpose()?.flatten().unwrap_or_else(kept));
    }
    let path = match install {
        Some(install) => match (install.resolve)(None) {
            Some(InstalledExecutable {
                refusal: Some(refusal),
                ..
            }) => return Err(refusal.to_owned()),
            found => found.map(|found| found.path),
        },
        None => detected_executable(spec, None),
    };
    Ok(path.map_or_else(kept, |path| path.to_string_lossy().into_owned()))
}

/// The native Windows installers coexist with legacy npm command shims.
#[cfg(windows)]
pub(super) fn windows_native_bin(name: &str) -> Option<&'static str> {
    match name {
        "grok" => Some(".grok/bin"),
        "qwen" => Some(".qwen/bin/qwen"),
        _ => None,
    }
}

/// Provider installation checks used only for implicit PATH lookups.
#[cfg(target_os = "macos")]
pub(super) fn incomplete_installation(name: &str, path: &Path) -> bool {
    match name {
        "copilot" => acp_providers::missing_copilot_platform_package(path),
        _ => false,
    }
}

/// Only collectors that use the same local account as the agent may
/// confirm an unknown installation. Never infer profile auth from a base row.
pub(crate) fn confirm_usage_auth(status: &mut Value, snapshot: &Value) -> bool {
    match snapshot["providerId"].as_str() {
        Some("antigravity") => antigravity::confirm_usage_auth(status, snapshot),
        _ => false,
    }
}

/// The values a provider's own config file sets, for providers that read them.
pub(crate) fn config_defaults(
    base_kind: &str,
    instance: Option<&ConfiguredAgentInstance>,
    base_dir: &Path,
) -> Option<Map<String, Value>> {
    match base_kind {
        "codex" => Some(codex::config_defaults(instance, base_dir)),
        _ => None,
    }
}

/// A native updater can publish separate release feeds for different installed majors.
pub(crate) fn native_release_urls(
    kind: &str,
    status: &Value,
    default: &'static [&'static str],
) -> Option<&'static [&'static str]> {
    match kind {
        "grok" => acp_providers::grok_release_urls(status, default),
        _ => Some(default),
    }
}

/// Applies what the user's settings for this agent change about a probed
/// status. `base_kind` is the provider a profile runs on; the settings are the
/// status's own kind, on the machine it was probed on.
pub(crate) fn apply_agent_settings(base_kind: &str, status: &mut Value, shared_settings: &Value) {
    let apply: fn(&mut Value, &Value) = match base_kind {
        "claude" => claude_context_windows::apply,
        "codex" => codex::apply_context_windows,
        _ => return,
    };
    let Some(kind) = status["kind"].as_str() else {
        return;
    };
    let settings = effective_agent_settings(shared_settings, kind, status["envDistro"].as_str());
    if let Some(capabilities) = status.get_mut("capabilities") {
        apply(capabilities, &settings);
    }
}

/// Adds what a profile's own settings declare to a probed status.
pub(crate) fn apply_profile_capabilities(status: &mut Value, instance: &ConfiguredAgentInstance) {
    if instance.driver == "opencode" {
        opencode::apply_local_profile(status, &instance.claude_profile_config, &instance.label);
    }
    if instance.driver == "claude" {
        claude_profile_capabilities::apply(
            &mut status["capabilities"],
            &instance.claude_profile_config,
        );
    }
}

pub fn probe_provider_runtime(
    base_kind: &str,
    bin: Option<&Path>,
    version: Option<&str>,
    instance_env: Option<&BTreeMap<String, String>>,
) -> Option<ProviderStatusOverlay> {
    match base_kind {
        "claude" => Some(claude::probe_claude(bin, version, instance_env)),
        "codex" => Some(codex::probe_codex(bin, version, instance_env)),
        "opencode" => Some(opencode::probe_opencode(bin, version, instance_env)),
        "antigravity" => Some(antigravity::probe_antigravity(bin, version, instance_env)),
        "gemini" => Some(acp_providers::probe_gemini(bin, version, instance_env)),
        "copilot" => Some(acp_providers::probe_copilot(bin, version, instance_env)),
        "qwen" => Some(acp_providers::probe_qwen(bin, version, instance_env)),
        "qoder" => Some(acp_providers::probe_qoder(bin, version, instance_env)),
        "grok" => Some(acp_providers::probe_grok(bin, false, version, instance_env)),
        "kimi" => Some(acp_providers::probe_kimi(bin, version, instance_env)),
        "factory" => Some(acp_providers::probe_factory(bin, version, instance_env)),
        "deepseek" => Some(acp_providers::probe_deepseek(bin, version, instance_env)),
        "devin" => Some(cli_providers::probe_devin(bin, version, instance_env)),
        "muse" => Some(cli_providers::probe_muse(bin, version, instance_env)),
        "pi" => Some(cli_providers::probe_pi(bin, version, instance_env)),
        "commandcode" => Some(cli_providers::probe_commandcode(bin, version, instance_env)),
        "fx" => Some(cli_providers::probe_fx(bin, version, instance_env)),
        _ => None,
    }
}

#[derive(Clone, Debug, Default)]
pub struct ConfiguredAgentInstance {
    pub id: String,
    pub kind: String,
    pub driver: String,
    pub label: String,
    pub binary: Option<String>,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub icon: Option<String>,
    pub version: Option<String>,
    pub auth_mode: Option<String>,
    pub auth_env_var: Option<String>,
    pub auth_acknowledged: bool,
    pub codex_home: Option<String>,
    pub codex_local_model: Option<String>,
    pub codex_local: bool,
    /// The settings of a Claude or OpenCode profile that shape its catalog.
    pub claude_profile_config: Value,
    pub fallback_models: Vec<String>,
    pub fallback_modes: Vec<String>,
    pub command_version: Option<String>,
}

#[derive(Clone, Copy, Debug)]
pub struct StatusCachePolicy {
    pub kind: &'static str,
    pub minimum_version: u32,
    pub retired_kinds: &'static [&'static str],
}

/// A provider kind that settings written by an old app can still name.
pub struct RetiredSettingsKind {
    pub kind: &'static str,
    /// The provider that took its settings over.
    pub successor: &'static str,
    /// The ACP registry install that was retired with it.
    pub registry_id: &'static str,
    /// Its `(model, effort)` as the successor spells them.
    pub normalize_model: fn(&str, Option<&str>) -> (String, Option<String>),
}

pub const RETIRED_SETTINGS_KINDS: &[RetiredSettingsKind] = &[RetiredSettingsKind {
    kind: "acp-generic:antigravity-acp",
    successor: "antigravity",
    registry_id: "antigravity-acp",
    normalize_model: antigravity_acp_model,
}];

fn antigravity_acp_model(model: &str, effort: Option<&str>) -> (String, Option<String>) {
    poracode_hostdb_writer::migrations::transforms::normalize_persisted_antigravity(
        model, effort, true,
    )
}

pub const PROVIDER_STATUS_CACHE_POLICIES: &[StatusCachePolicy] = &[
    StatusCachePolicy {
        kind: "acp-generic",
        minimum_version: 93,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "antigravity",
        minimum_version: 100,
        retired_kinds: &["acp-generic:antigravity-acp"],
    },
    StatusCachePolicy {
        kind: "claude",
        minimum_version: 98,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "codex",
        minimum_version: 94,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "commandcode",
        minimum_version: 94,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "copilot",
        minimum_version: 95,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "deepseek",
        minimum_version: 93,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "devin",
        minimum_version: 96,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "factory",
        minimum_version: 93,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "fx",
        minimum_version: 93,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "gemini",
        minimum_version: 93,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "grok",
        minimum_version: 97,
        retired_kinds: &["cursor", "acp-generic:cursor"],
    },
    StatusCachePolicy {
        kind: "kimi",
        minimum_version: 94,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "muse",
        minimum_version: 93,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "opencode",
        minimum_version: 93,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "pi",
        minimum_version: 93,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "qoder",
        minimum_version: 94,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "qwen",
        minimum_version: 97,
        retired_kinds: &[],
    },
];

/// The npm 0.x CLI's built-in updater stays on the legacy release channel.
pub(crate) fn requires_channel_install(kind: &str, version: Option<&str>) -> bool {
    kind == "qwen" && version.is_none_or(|v| v.trim_start_matches('v').starts_with("0."))
}

pub struct AcpNpxArgRewritePolicy {
    pub registry_id: &'static str,
    pub rewrites: &'static [(&'static str, &'static str, &'static str)],
}

const ACP_NPX_ARG_REWRITE_POLICIES: &[AcpNpxArgRewritePolicy] = &[AcpNpxArgRewritePolicy {
    registry_id: "factory-droid",
    rewrites: &[("--output-format", "acp-daemon", "acp")],
}];

pub fn is_retired_acp_generic_id(id: &str) -> bool {
    let qualified = format!("acp-generic:{id}");
    PROVIDER_STATUS_CACHE_POLICIES.iter().any(|policy| {
        policy
            .retired_kinds
            .iter()
            .any(|retired| *retired == qualified || *retired == id)
    })
}

pub fn acp_registry_retired_reason(id: &str) -> Option<&'static str> {
    if is_retired_acp_generic_id(id) {
        Some(
            "This ACP registry agent has been retired because built-in provider support is included.",
        )
    } else {
        None
    }
}

/// Whether a startup probe skips model discovery, so the last probed list
/// stands in until the next refresh.
pub(crate) fn reuses_startup_inventory(kind: &str) -> bool {
    kind == "gemini"
}

/// An update command a provider derives from where its CLI is installed, in
/// place of the CLI's own updater.
pub(crate) fn install_path_update(
    kind: &str,
    env_kind: &str,
    install_path: &str,
) -> Option<(&'static str, Vec<String>)> {
    match kind {
        "commandcode" => commandcode_update::from_install_path(env_kind, install_path),
        _ => None,
    }
}

pub fn acp_registry_npx_arg_rewrites(
    registry_id: &str,
) -> &'static [(&'static str, &'static str, &'static str)] {
    ACP_NPX_ARG_REWRITE_POLICIES
        .iter()
        .find(|policy| policy.registry_id == registry_id)
        .map_or(&[], |policy| policy.rewrites)
}

fn string_list_from(val: &Value) -> Vec<String> {
    val.as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn non_empty_trimmed(val: &Value) -> Option<String> {
    val.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn insert_env_entries(env_map: &mut BTreeMap<String, String>, val: &Value) {
    let Some(obj) = val.as_object() else {
        return;
    };
    for (k, v) in obj {
        if let Some(s) = v.as_str() {
            env_map.insert(k.clone(), s.to_owned());
        } else if let Some(s) = v.get("value").and_then(Value::as_str) {
            env_map.insert(k.clone(), s.to_owned());
        }
    }
}

fn parse_single_agent_instance(
    fallback_id: Option<&str>,
    entry: &Value,
    seen_kinds: &mut HashSet<String>,
    distro: Option<&str>,
) -> Option<ConfiguredAgentInstance> {
    if entry["enabled"].as_bool() == Some(false) {
        return None;
    }
    let driver = entry["driver"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let driver =
        crate::agent_profiles::profile_driver(driver).map_or(driver, |profile| profile.driver);
    let id = entry["id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| fallback_id.map(str::trim).filter(|s| !s.is_empty()))?;
    if driver == "acp-generic"
        && (is_retired_acp_generic_id(id)
            || crate::native_supervisor::detection_usage::is_first_class_acp_registry_id(id))
    {
        return None;
    }
    let kind = format!("{driver}:{id}");
    if !seen_kinds.insert(kind.clone()) {
        return None;
    }

    let cfg = entry.get("config");
    let has_env_cmds = cfg.and_then(|c| c.get("environmentCommands")).is_some();
    // An agent installed per environment keeps one command for each of them.
    let native_cmd_cfg = if has_env_cmds {
        cfg.and_then(|c| c.get("environmentCommands"))
            .and_then(|ec| match distro {
                Some(distro) => ec.get("wsl").and_then(|wsl| wsl.get(distro)),
                None => ec.get("native"),
            })
    } else {
        cfg
    };

    let binary = if has_env_cmds {
        native_cmd_cfg.and_then(|c| non_empty_trimmed(&c["binary"]))
    } else {
        native_cmd_cfg
            .and_then(|c| non_empty_trimmed(&c["binary"]))
            .or_else(|| non_empty_trimmed(&entry["binary"]))
            .or_else(|| non_empty_trimmed(&entry["command"]))
    };

    let args = if has_env_cmds {
        native_cmd_cfg
            .map(|c| string_list_from(&c["args"]))
            .unwrap_or_default()
    } else {
        native_cmd_cfg
            .and_then(|c| c.get("args").and_then(Value::as_array))
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_else(|| string_list_from(&entry["args"]))
    };

    let mut env_map = BTreeMap::new();
    if let Some(c) = cfg {
        insert_env_entries(&mut env_map, &c["env"]);
    }
    if let Some(nc) = native_cmd_cfg {
        insert_env_entries(&mut env_map, &nc["env"]);
    }
    insert_env_entries(&mut env_map, &entry["env"]);
    insert_env_entries(&mut env_map, &entry["environment"]);

    let label = non_empty_trimmed(&entry["displayName"])
        .or_else(|| non_empty_trimmed(&entry["label"]))
        .or_else(|| non_empty_trimmed(&entry["name"]))
        .or_else(|| binary.clone())
        .unwrap_or_else(|| id.to_owned());

    let command_version = native_cmd_cfg.and_then(|c| non_empty_trimmed(&c["version"]));
    let version = non_empty_trimmed(&entry["version"]);
    let icon = non_empty_trimmed(&entry["icon"]);
    let auth_mode = cfg.and_then(|c| non_empty_trimmed(&c["authMode"]));
    let auth_env_var = cfg.and_then(|c| non_empty_trimmed(&c["authEnvVar"]));
    let acknowledged = &entry["authAcknowledged"];
    let auth_acknowledged = match distro {
        Some(distro) => &acknowledged["wsl"][distro],
        None => &acknowledged["native"],
    }
    .as_bool()
        == Some(true);
    let fallback_models = cfg
        .and_then(|c| {
            c.get("capabilities")
                .map(|cap| string_list_from(&cap["models"]))
        })
        .unwrap_or_default();
    let fallback_modes = cfg
        .and_then(|c| {
            c.get("capabilities")
                .map(|cap| string_list_from(&cap["modes"]))
        })
        .unwrap_or_default();

    Some(ConfiguredAgentInstance {
        id: id.to_owned(),
        kind,
        driver: driver.to_owned(),
        label,
        binary,
        args,
        env: env_map,
        icon,
        version,
        auth_mode,
        auth_env_var,
        auth_acknowledged,
        codex_home: cfg.and_then(|c| non_empty_trimmed(&c["homeDir"])),
        codex_local_model: cfg.and_then(|c| non_empty_trimmed(&c["local"]["model"])),
        codex_local: cfg.is_some_and(|c| !c["local"].is_null()),
        claude_profile_config: if driver == "claude" {
            serde_json::json!({
                "configDir": cfg.and_then(|c| c.get("configDir")),
                "local": cfg.and_then(|c| c.get("local")),
                "models": cfg.and_then(|c| c.get("models")),
                "efforts": cfg.and_then(|c| c.get("efforts")),
                "defaultEffort": cfg.and_then(|c| c.get("defaultEffort")),
                "modelEfforts": cfg.and_then(|c| c.get("modelEfforts"))
            })
        } else if driver == "opencode" {
            serde_json::json!({
                "connection": cfg.and_then(|c| c.get("connection")),
                "model": cfg.and_then(|c| c.get("model"))
            })
        } else {
            Value::Null
        },
        fallback_models,
        fallback_modes,
        command_version,
    })
}

/// Configured instances with their sealed values opened for a local probe. A
/// value that cannot be opened is left out rather than passed on sealed.
pub fn configured_agent_instances(
    root: &std::path::Path,
    shared_settings: &Value,
) -> Vec<ConfiguredAgentInstance> {
    configured_agent_instances_in(root, shared_settings, None)
}

/// [`configured_agent_instances`] as a WSL distribution runs them, when one is
/// named.
pub fn configured_agent_instances_in(
    root: &std::path::Path,
    shared_settings: &Value,
    distro: Option<&str>,
) -> Vec<ConfiguredAgentInstance> {
    let secrets = crate::secret_keyring::SecretKeyring::for_root(root);
    let mut instances = parse_instances(shared_settings, distro);
    for instance in &mut instances {
        instance
            .env
            .retain(|name, value| match secrets.open(value) {
                Ok(opened) => {
                    *value = opened;
                    true
                }
                Err(error) => {
                    eprintln!("[hostd] saved value of {name} was skipped: {error}");
                    false
                }
            });
    }
    instances
}

pub fn parse_configured_agent_instances(shared_settings: &Value) -> Vec<ConfiguredAgentInstance> {
    parse_instances(shared_settings, None)
}

fn parse_instances(shared_settings: &Value, distro: Option<&str>) -> Vec<ConfiguredAgentInstance> {
    let Some(raw_instances) = shared_settings.get("agentInstances") else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen_kinds = HashSet::new();
    if let Some(map) = raw_instances.as_object() {
        for (key, entry) in map {
            if let Some(parsed) =
                parse_single_agent_instance(Some(key), entry, &mut seen_kinds, distro)
            {
                out.push(parsed);
            }
        }
    } else if let Some(arr) = raw_instances.as_array() {
        for entry in arr {
            if let Some(parsed) = parse_single_agent_instance(None, entry, &mut seen_kinds, distro)
            {
                out.push(parsed);
            }
        }
    }
    out
}

pub fn probe_acp_generic(instance: &ConfiguredAgentInstance) -> Value {
    acp_providers::probe_acp_generic_instance(instance, Duration::from_secs(20))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn legacy_sdk_profiles_are_discovered_under_the_combined_provider() {
        let profiles = parse_configured_agent_instances(&json!({
            "agentInstances":{"work":{"driver":"cursor","environment":{"CURSOR_API_KEY":{"value":"work"}}}}
        }));
        assert_eq!(profiles[0].kind, "grok:work");
        assert_eq!(profiles[0].driver, "grok");
        assert_eq!(profiles[0].env["CURSOR_API_KEY"], "work");
    }

    #[test]
    fn probes_get_opened_values_and_never_ciphertext() {
        let dir = tempfile::tempdir().expect("root");
        let sealed = crate::secret_keyring::SecretKeyring::for_root(dir.path())
            .seal("api-key")
            .expect("seal");
        let settings = json!({"agentInstances": {"work": {"id": "work", "driver": "claude", "environment": {
            "KEY": {"value": sealed, "sensitive": true},
            "PLAIN": {"value": "plain"},
            "BROKEN": {"value": "lc-safe:v1:AAAA:AAAA:AAAA", "sensitive": true}
        }}}});
        let instances = configured_agent_instances(dir.path(), &settings);
        assert_eq!(
            instances[0].env,
            BTreeMap::from([
                ("KEY".to_owned(), "api-key".to_owned()),
                ("PLAIN".to_owned(), "plain".to_owned()),
            ])
        );
    }

    #[test]
    fn parses_agent_instances_object_map_with_env_commands_and_env_objects() {
        let settings = json!({
            "agentInstances": {
                "custom-agent": {
                    "id": "custom-agent",
                    "driver": "acp-generic",
                    "displayName": "Custom Agent",
                    "icon": "sparkles",
                    "authAcknowledged": { "native": true },
                    "environment": {
                        "API_TOKEN": { "value": "secret-123", "sensitive": true }
                    },
                    "config": {
                        "binary": "root-bin",
                        "args": ["--root"],
                        "authMode": "envVar",
                        "authEnvVar": "API_TOKEN",
                        "capabilities": { "models": ["m1"], "modes": ["agent", "plan"] },
                        "environmentCommands": {
                            "native": {
                                "binary": "native-bin",
                                "args": ["--acp"],
                                "env": { "EXTRA": "1" },
                                "version": "1.2.3"
                            }
                        }
                    }
                },
                "wsl-only": {
                    "id": "wsl-only",
                    "driver": "acp-generic",
                    "config": {
                        "binary": "should-not-leak-native",
                        "environmentCommands": {
                            "wsl": { "Ubuntu": { "binary": "wsl-bin" } }
                        }
                    }
                },
                "antigravity-acp": {
                    "id": "antigravity-acp",
                    "driver": "acp-generic",
                    "config": { "binary": "retired" }
                }
            }
        });
        let parsed = parse_configured_agent_instances(&settings);
        assert_eq!(parsed.len(), 2);
        let custom = parsed
            .iter()
            .find(|i| i.kind == "acp-generic:custom-agent")
            .expect("custom-agent");
        assert_eq!(custom.label, "Custom Agent");
        assert_eq!(custom.binary.as_deref(), Some("native-bin"));
        assert_eq!(custom.args, vec!["--acp"]);
        assert_eq!(
            custom.env.get("API_TOKEN").map(String::as_str),
            Some("secret-123")
        );
        assert_eq!(custom.env.get("EXTRA").map(String::as_str), Some("1"));
        assert_eq!(custom.command_version.as_deref(), Some("1.2.3"));
        assert!(custom.auth_acknowledged);
        // A sign-in on this machine says nothing about a distribution.
        assert!(
            parse_instances(&settings, Some("Ubuntu"))
                .iter()
                .all(|instance| !instance.auth_acknowledged)
        );
        assert_eq!(custom.fallback_models, vec!["m1"]);

        let wsl_only = parsed
            .iter()
            .find(|i| i.kind == "acp-generic:wsl-only")
            .expect("wsl-only");
        assert_eq!(wsl_only.binary, None);
    }

    #[test]
    fn saved_context_windows_apply_per_kind_and_machine() {
        let settings = json!({
            "agentSettings": {
                "codex": {"contextWindows": r#"["300k","500k"]"#},
                "claude:work": {"contextWindows": r#"["600k","1m"]"#},
            },
            "machineSettings": {"local/wsl:fixture": {"agentSettings": {
                "codex": {"contextWindows": r#"["128k"]"#},
            }}},
        });
        let codex = || {
            json!({"kind": "codex", "capabilities": {
                "contextSizes": [{"id": "400k", "label": "400k"}],
                "modelContextSizes": {"gpt-5.5": ["400k"]},
                "defaultContextSize": "400k",
            }})
        };

        let mut native = codex();
        apply_agent_settings("codex", &mut native, &settings);
        assert_eq!(native["capabilities"]["defaultContextSize"], "300k");
        assert_eq!(
            native["capabilities"]["modelContextSizes"],
            json!({"gpt-5.5": ["300k", "500k"]})
        );

        let mut distro = codex();
        distro["envDistro"] = json!("fixture");
        apply_agent_settings("codex", &mut distro, &settings);
        assert_eq!(distro["capabilities"]["defaultContextSize"], "128k");

        // A profile reads its own list and runs on its provider's rules.
        let mut profile = json!({"kind": "claude:work", "capabilities": {
            "modelContextSizes": {"claude-opus-5": ["400k", "1m"]},
        }});
        apply_agent_settings("claude", &mut profile, &settings);
        assert_eq!(
            profile["capabilities"]["modelContextSizes"]["claude-opus-5"],
            json!(["600k", "1m"])
        );

        let mut other = codex();
        apply_agent_settings("gemini", &mut other, &settings);
        assert_eq!(other, codex());
    }
}
