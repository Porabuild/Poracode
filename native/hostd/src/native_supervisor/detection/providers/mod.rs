//! Per-provider detection, model probing, capability formatting, and instance
//! discovery (`agentInstances` profiles + `acp-generic:*`).

pub mod acp_providers;
pub mod antigravity;
pub mod claude;
pub mod cli_providers;
pub mod codex;
pub mod opencode;

use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::time::Duration;

use serde_json::Value;

use crate::native_supervisor::detection::capabilities::ProviderStatusOverlay;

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
        "grok" => Some(acp_providers::probe_grok(bin, version, instance_env)),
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

#[derive(Clone, Debug)]
pub struct ConfiguredAgentInstance {
    pub kind: String,
    pub driver: String,
    pub label: String,
    pub binary: Option<String>,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

#[derive(Clone, Copy, Debug)]
pub struct StatusCachePolicy {
    pub kind: &'static str,
    pub minimum_version: u32,
    pub retired_kinds: &'static [&'static str],
}

pub const PROVIDER_STATUS_CACHE_POLICIES: &[StatusCachePolicy] = &[
    StatusCachePolicy {
        kind: "acp-generic",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "antigravity",
        minimum_version: 92,
        retired_kinds: &["acp-generic:antigravity-acp"],
    },
    StatusCachePolicy {
        kind: "claude",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "codex",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "commandcode",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "copilot",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "deepseek",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "devin",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "factory",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "fx",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "gemini",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "grok",
        minimum_version: 92,
        retired_kinds: &["cursor", "acp-generic:cursor"],
    },
    StatusCachePolicy {
        kind: "kimi",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "muse",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "opencode",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "pi",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "qoder",
        minimum_version: 92,
        retired_kinds: &[],
    },
    StatusCachePolicy {
        kind: "qwen",
        minimum_version: 92,
        retired_kinds: &[],
    },
];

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

pub fn acp_registry_npx_arg_rewrites(
    registry_id: &str,
) -> &'static [(&'static str, &'static str, &'static str)] {
    ACP_NPX_ARG_REWRITE_POLICIES
        .iter()
        .find(|policy| policy.registry_id == registry_id)
        .map_or(&[], |policy| policy.rewrites)
}

pub fn parse_configured_agent_instances(shared_settings: &Value) -> Vec<ConfiguredAgentInstance> {
    let Some(arr) = shared_settings
        .get("agentInstances")
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen_kinds = HashSet::new();
    for entry in arr {
        if entry["enabled"].as_bool() == Some(false) {
            continue;
        }
        let Some(driver) = entry["driver"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(id) = entry["id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if driver == "acp-generic"
            && (is_retired_acp_generic_id(id)
                || crate::native_supervisor::detection_usage::is_first_class_acp_registry_id(id))
        {
            continue;
        }
        let kind = format!("{driver}:{id}");
        if !seen_kinds.insert(kind.clone()) {
            continue;
        }
        let label = entry["displayName"]
            .as_str()
            .or_else(|| entry["label"].as_str())
            .or_else(|| entry["name"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_owned();
        let binary = entry["binary"]
            .as_str()
            .or_else(|| entry["command"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let args = entry["args"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let mut env_map = BTreeMap::new();
        if let Some(obj) = entry["environment"]
            .as_object()
            .or_else(|| entry["env"].as_object())
        {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    env_map.insert(k.clone(), s.to_owned());
                }
            }
        }
        out.push(ConfiguredAgentInstance {
            kind,
            driver: driver.to_owned(),
            label,
            binary,
            args,
            env: env_map,
        });
    }
    out
}

pub fn probe_acp_generic(instance: &ConfiguredAgentInstance) -> Value {
    let binary = instance.binary.as_deref().unwrap_or("");
    acp_providers::probe_acp_generic_instance(
        &instance.kind,
        &instance.label,
        binary,
        &instance.args,
        &instance.env,
        Duration::from_secs(20),
    )
}
