//! Unified provider runtime dispatcher (performance-plan Phases 6.2, 6.4,
//! and 6.5).
//!
//! The dispatcher is the provider-neutral seam between a thread launch and the
//! runtime that serves it. Class 1 providers are resolved from their
//! declarative ACP manifests (the generic [`crate::acp_client`] lane); Class 2
//! providers map to their dedicated Rust protocol runtime; Class 3 providers
//! map to the on-demand Node sidecar. Claude is the one provider with two
//! lanes: Decision 9 keeps the sidecar as the default and treats the Rust
//! stream-json client as an opt-in spike, so enabling that flag never changes
//! any other provider.
//!
//! The dispatcher knows only provider ids and lane selection. Protocol
//! payloads, launch arguments, and provider-specific behavior stay in their
//! own modules; the returned [`RuntimeLaunchPlan`] only carries the selected
//! lane plus the Class 1 manifest the launch needs.

use std::collections::BTreeMap;
use std::fmt;

use crate::acp_manifest::{AcpProviderManifest, ManifestError};

/// Provider class from the Phase 6 provider boundary (decision 4).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProviderClass {
    /// Declarative ACP manifest served by the shared Rust ACP client.
    Class1Acp,
    /// Dedicated native protocol runtime implemented in Rust.
    Class2Native,
    /// On-demand Node sidecar runtime.
    Class3NodeSidecar,
}

/// The concrete runtime lane a provider launch is dispatched to.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RuntimeLane {
    /// Shared ACP JSON-RPC client, driven by a Class 1 manifest.
    Acp,
    /// Codex `app-server` JSON-RPC over stdio.
    CodexJsonRpc,
    /// OpenCode loopback HTTP with server-sent events.
    OpenCodeHttpSse,
    /// Muse MSP JSONL over stdio.
    MuseMsp,
    /// Pi JSONL over stdio.
    PiJsonl,
    /// Devin ACP JSONL over stdio.
    DevinAcp,
    /// Antigravity built-in `agy acp` server.
    AntigravityAcp,
    /// Grok `agent stdio` ACP server.
    GrokAcp,
    /// Claude CLI stream-json control-protocol spike (Decision 9 opt-in).
    ClaudeStreamJson,
    /// On-demand Node sidecar process.
    NodeSidecar,
}

/// A resolved launch decision for one provider.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RuntimeLaunchPlan {
    /// Provider id the plan was resolved for.
    pub provider_id: String,
    /// Provider class that owns the provider.
    pub class: ProviderClass,
    /// Runtime lane that serves the launch.
    pub lane: RuntimeLane,
    /// Class 1 manifest when `class` is [`ProviderClass::Class1Acp`].
    pub manifest: Option<AcpProviderManifest>,
}

/// Class 2 providers and their native runtime lanes.
const CLASS2_PROVIDERS: [(&str, RuntimeLane); 7] = [
    ("codex", RuntimeLane::CodexJsonRpc),
    ("opencode", RuntimeLane::OpenCodeHttpSse),
    ("muse", RuntimeLane::MuseMsp),
    ("pi", RuntimeLane::PiJsonl),
    ("devin", RuntimeLane::DevinAcp),
    ("antigravity", RuntimeLane::AntigravityAcp),
    ("grok", RuntimeLane::GrokAcp),
];

/// Class 3 providers that run in the on-demand Node sidecar.
const CLASS3_PROVIDERS: [(&str, RuntimeLane); 2] = [
    ("cursor", RuntimeLane::NodeSidecar),
    ("claude", RuntimeLane::NodeSidecar),
];

/// The provider id whose lane Decision 9 makes selectable.
const CLAUDE_PROVIDER_ID: &str = "claude";

/// Resolves provider ids to their runtime class, lane, and launch metadata.
#[derive(Debug)]
pub struct ProviderRuntimeDispatcher {
    class1: BTreeMap<String, AcpProviderManifest>,
    enable_claude_rust_spike: bool,
}

impl ProviderRuntimeDispatcher {
    /// Load the Class 1 manifests from the provider layer's exported JSON.
    ///
    /// The Claude stream-json spike stays disabled (Decision 9); enable it
    /// with [`Self::with_claude_rust_spike`].
    pub fn from_manifests_json(json: &str) -> Result<Self, DispatcherError> {
        Self::from_manifests(AcpProviderManifest::parse_all(json)?)
    }

    /// Build a dispatcher from parsed Class 1 manifests.
    ///
    /// Manifests are validated again so a caller that constructs them
    /// programmatically cannot bypass the schema rules. Duplicate ids and ids
    /// already owned by a Class 2 or Class 3 runtime are refused, keeping
    /// resolution unambiguous.
    pub fn from_manifests(manifests: Vec<AcpProviderManifest>) -> Result<Self, DispatcherError> {
        let mut class1 = BTreeMap::new();
        for manifest in manifests {
            manifest.validate()?;
            if is_class2_or_class3(&manifest.id) {
                return Err(DispatcherError::ReservedProviderId(manifest.id));
            }
            let id = manifest.id.clone();
            if class1.insert(id.clone(), manifest).is_some() {
                return Err(ManifestError::DuplicateProvider(id).into());
            }
        }
        Ok(Self {
            class1,
            enable_claude_rust_spike: false,
        })
    }

    /// Select the Claude stream-json spike lane instead of the sidecar.
    ///
    /// Only `claude` is affected; every other provider keeps its lane.
    pub fn with_claude_rust_spike(mut self, enabled: bool) -> Self {
        self.enable_claude_rust_spike = enabled;
        self
    }

    /// Whether the Claude stream-json spike is enabled.
    pub fn claude_rust_spike_enabled(&self) -> bool {
        self.enable_claude_rust_spike
    }

    /// Resolve one provider id to its typed launch plan.
    pub fn resolve(&self, provider_id: &str) -> Result<RuntimeLaunchPlan, DispatcherError> {
        let provider_id = provider_id.trim();
        if let Some(manifest) = self.class1.get(provider_id) {
            return Ok(RuntimeLaunchPlan {
                provider_id: provider_id.to_owned(),
                class: ProviderClass::Class1Acp,
                lane: RuntimeLane::Acp,
                manifest: Some(manifest.clone()),
            });
        }
        if let Some((_, lane)) = CLASS2_PROVIDERS.iter().find(|(id, _)| id == &provider_id) {
            return Ok(RuntimeLaunchPlan {
                provider_id: provider_id.to_owned(),
                class: ProviderClass::Class2Native,
                lane: *lane,
                manifest: None,
            });
        }
        if let Some((_, lane)) = CLASS3_PROVIDERS.iter().find(|(id, _)| id == &provider_id) {
            let lane = if provider_id == CLAUDE_PROVIDER_ID && self.enable_claude_rust_spike {
                RuntimeLane::ClaudeStreamJson
            } else {
                *lane
            };
            return Ok(RuntimeLaunchPlan {
                provider_id: provider_id.to_owned(),
                class: ProviderClass::Class3NodeSidecar,
                lane,
                manifest: None,
            });
        }
        Err(DispatcherError::UnknownProvider(provider_id.to_owned()))
    }
}

fn is_class2_or_class3(provider_id: &str) -> bool {
    CLASS2_PROVIDERS
        .iter()
        .chain(CLASS3_PROVIDERS.iter())
        .any(|(id, _)| id == &provider_id)
}

/// Why a provider launch could not be resolved.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DispatcherError {
    /// The Class 1 manifest document is invalid.
    Manifest(ManifestError),
    /// A Class 1 manifest claims an id owned by a Class 2 or Class 3 runtime.
    ReservedProviderId(String),
    /// No runtime is registered for the provider id.
    UnknownProvider(String),
}

impl fmt::Display for DispatcherError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Manifest(error) => write!(f, "{error}"),
            Self::ReservedProviderId(id) => {
                write!(
                    f,
                    "provider id {id:?} is reserved by a native or sidecar runtime"
                )
            }
            Self::UnknownProvider(id) => write!(f, "unknown provider id {id:?}"),
        }
    }
}

impl std::error::Error for DispatcherError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Manifest(error) => Some(error),
            Self::ReservedProviderId(_) | Self::UnknownProvider(_) => None,
        }
    }
}

impl From<ManifestError> for DispatcherError {
    fn from(error: ManifestError) -> Self {
        Self::Manifest(error)
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    fn class1_manifests_json() -> String {
        json!([
            {
                "id": "qwen",
                "displayName": "Qwen Code",
                "binary": "qwen",
                "acpArgs": ["--acp"],
                "supportsMcp": true,
                "supportsSteering": false,
                "supportsSessionResume": true,
                "hookSupported": false
            },
            {
                "id": "qoder",
                "displayName": "Qoder",
                "binary": "qodercli",
                "acpArgs": ["--acp"],
                "supportsMcp": true,
                "supportsSteering": false,
                "supportsSessionResume": true,
                "hookSupported": true
            },
            {
                "id": "factory",
                "displayName": "Factory Droid",
                "binary": "droid",
                "acpArgs": ["exec", "--output-format", "acp"],
                "supportsMcp": true,
                "supportsSteering": true,
                "supportsSessionResume": true,
                "hookSupported": false
            },
            {
                "id": "fx",
                "displayName": "fx",
                "binary": "fx",
                "acpArgs": ["acp"],
                "supportsMcp": true,
                "supportsSteering": true,
                "supportsSessionResume": true,
                "hookSupported": false
            },
            {
                "id": "copilot",
                "displayName": "GitHub Copilot",
                "binary": "copilot",
                "acpArgs": ["--acp", "--stdio"],
                "supportsMcp": true,
                "supportsSteering": false,
                "supportsSessionResume": true,
                "hookSupported": true
            },
            {
                "id": "deepseek",
                "displayName": "DeepSeek Harness",
                "binary": "dsh",
                "acpArgs": ["acp"],
                "supportsMcp": true,
                "supportsSteering": false,
                "supportsSessionResume": true,
                "hookSupported": false
            },
            {
                "id": "commandcode",
                "displayName": "Command Code",
                "binary": "command-code",
                "acpArgs": ["acp"],
                "supportsMcp": true,
                "supportsSteering": false,
                "supportsSessionResume": true,
                "hookSupported": true
            },
            {
                "id": "gemini",
                "displayName": "Gemini",
                "binary": "gemini",
                "acpArgs": ["--acp", "--skip-trust"],
                "supportsMcp": true,
                "supportsSteering": false,
                "supportsSessionResume": true,
                "hookSupported": true
            },
            {
                "id": "kimi",
                "displayName": "Kimi Code",
                "binary": "kimi",
                "acpArgs": ["acp"],
                "supportsMcp": true,
                "supportsSteering": false,
                "supportsSessionResume": true,
                "hookSupported": false
            },
            {
                "id": "acp-generic",
                "displayName": "Generic ACP",
                "binary": "",
                "acpArgs": [],
                "supportsMcp": true,
                "supportsSteering": false,
                "supportsSessionResume": false,
                "hookSupported": false
            }
        ])
        .to_string()
    }

    fn dispatcher() -> ProviderRuntimeDispatcher {
        ProviderRuntimeDispatcher::from_manifests_json(&class1_manifests_json())
            .expect("class 1 manifests")
    }

    #[test]
    fn every_class1_manifest_resolves_to_the_shared_acp_lane() {
        let dispatcher = dispatcher();
        let expected = [
            ("qwen", "qwen", vec!["--acp"]),
            ("qoder", "qodercli", vec!["--acp"]),
            ("factory", "droid", vec!["exec", "--output-format", "acp"]),
            ("fx", "fx", vec!["acp"]),
            ("copilot", "copilot", vec!["--acp", "--stdio"]),
            ("deepseek", "dsh", vec!["acp"]),
            ("commandcode", "command-code", vec!["acp"]),
            ("gemini", "gemini", vec!["--acp", "--skip-trust"]),
            ("kimi", "kimi", vec!["acp"]),
            ("acp-generic", "", vec![]),
        ];
        for (id, binary, acp_args) in expected {
            let plan = dispatcher.resolve(id).expect("class 1 provider");
            assert_eq!(plan.provider_id, id);
            assert_eq!(plan.class, ProviderClass::Class1Acp);
            assert_eq!(plan.lane, RuntimeLane::Acp);
            let manifest = plan
                .manifest
                .expect("class 1 launch plan carries its manifest");
            assert_eq!(manifest.id, id);
            assert_eq!(manifest.binary, binary);
            assert_eq!(manifest.acp_args, acp_args);
        }
    }

    #[test]
    fn every_class2_native_provider_resolves_to_its_dedicated_lane() {
        let dispatcher = dispatcher();
        let expected = [
            ("codex", RuntimeLane::CodexJsonRpc),
            ("opencode", RuntimeLane::OpenCodeHttpSse),
            ("muse", RuntimeLane::MuseMsp),
            ("pi", RuntimeLane::PiJsonl),
            ("devin", RuntimeLane::DevinAcp),
            ("antigravity", RuntimeLane::AntigravityAcp),
            ("grok", RuntimeLane::GrokAcp),
        ];
        let mut lanes = Vec::new();
        for (id, lane) in expected {
            assert!(
                !lanes.contains(&lane),
                "{lane:?} must be unique per provider"
            );
            lanes.push(lane);
            let plan = dispatcher.resolve(id).expect("class 2 provider");
            assert_eq!(plan.provider_id, id);
            assert_eq!(plan.class, ProviderClass::Class2Native);
            assert_eq!(plan.lane, lane);
            assert!(plan.manifest.is_none(), "{id} has no ACP manifest");
        }
    }

    #[test]
    fn class3_providers_default_to_the_node_sidecar() {
        let dispatcher = dispatcher();
        assert!(!dispatcher.claude_rust_spike_enabled());
        for id in ["cursor", "claude"] {
            let plan = dispatcher.resolve(id).expect("class 3 provider");
            assert_eq!(plan.provider_id, id);
            assert_eq!(plan.class, ProviderClass::Class3NodeSidecar);
            assert_eq!(plan.lane, RuntimeLane::NodeSidecar);
            assert!(plan.manifest.is_none(), "{id} has no ACP manifest");
        }
    }

    #[test]
    fn decision_9_claude_spike_is_opt_in_and_only_moves_claude() {
        let spike = dispatcher().with_claude_rust_spike(true);
        assert!(spike.claude_rust_spike_enabled());

        let claude = spike.resolve("claude").expect("spike claude");
        assert_eq!(claude.class, ProviderClass::Class3NodeSidecar);
        assert_eq!(claude.lane, RuntimeLane::ClaudeStreamJson);
        assert!(claude.manifest.is_none());

        let cursor = spike.resolve("cursor").expect("cursor");
        assert_eq!(cursor.class, ProviderClass::Class3NodeSidecar);
        assert_eq!(cursor.lane, RuntimeLane::NodeSidecar);

        let qwen = spike.resolve("qwen").expect("qwen");
        assert_eq!(qwen.lane, RuntimeLane::Acp);
        let codex = spike.resolve("codex").expect("codex");
        assert_eq!(codex.lane, RuntimeLane::CodexJsonRpc);

        let disabled = spike.with_claude_rust_spike(false);
        assert!(!disabled.claude_rust_spike_enabled());
        assert_eq!(
            disabled.resolve("claude").expect("claude").lane,
            RuntimeLane::NodeSidecar
        );
    }

    #[test]
    fn unknown_provider_ids_are_rejected_cleanly() {
        let dispatcher = dispatcher();
        for id in ["", "unknown", "Claude", "codexx"] {
            assert_eq!(
                dispatcher.resolve(id),
                Err(DispatcherError::UnknownProvider(id.to_owned()))
            );
        }
        let error = dispatcher.resolve("mystery").expect_err("unknown provider");
        assert_eq!(error.to_string(), "unknown provider id \"mystery\"");
    }

    #[test]
    fn class1_manifests_cannot_shadow_native_or_sidecar_ids() {
        let values: Vec<serde_json::Value> =
            serde_json::from_str(&class1_manifests_json()).expect("manifest array");
        for reserved in ["codex", "cursor", "claude"] {
            let mut shadow = values[0].clone();
            shadow["id"] = json!(reserved);
            let mut with_shadow = values.clone();
            with_shadow.push(shadow);
            let result = ProviderRuntimeDispatcher::from_manifests_json(
                &serde_json::Value::Array(with_shadow).to_string(),
            );
            assert!(
                matches!(
                    result,
                    Err(DispatcherError::ReservedProviderId(id)) if id == reserved
                ),
                "{reserved} must stay reserved"
            );
        }
    }

    #[test]
    fn programmatic_manifests_are_validated_and_duplicates_are_refused() {
        let manifests =
            AcpProviderManifest::parse_all(&class1_manifests_json()).expect("manifest array");
        assert!(ProviderRuntimeDispatcher::from_manifests(manifests.clone()).is_ok());

        let mut duplicate = manifests.clone();
        duplicate.push(manifests[0].clone());
        let error = ProviderRuntimeDispatcher::from_manifests(duplicate)
            .expect_err("duplicate manifests must be refused");
        assert_eq!(
            error,
            DispatcherError::Manifest(ManifestError::DuplicateProvider("qwen".to_owned()))
        );

        let mut invalid = manifests;
        invalid[0].id = "  ".to_owned();
        let error = ProviderRuntimeDispatcher::from_manifests(invalid)
            .expect_err("invalid manifests must be refused");
        assert_eq!(
            error,
            DispatcherError::Manifest(ManifestError::EmptyField("id"))
        );
    }
}
