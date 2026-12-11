//! Declarative Class 1 ACP provider manifests (performance-plan Phase 6.4).
//!
//! Classes 1 and 2 become declarative manifests plus Rust runtimes. This is
//! the Rust side of the Class 1 manifest contract: it mirrors
//! `src/supervisor/agents/acp/providerManifest.ts` field for field (serde
//! camelCase, `deny_unknown_fields`), so the provider layer can hand the same
//! JSON to the supervisor without a translation step.
//!
//! Field meanings, from the provider layer:
//! - `binary` is the executable spawned for the ACP session; the generic ACP
//!   driver has no fixed executable and uses the empty-string sentinel.
//! - `acpArgs` is the static argument prefix that selects ACP mode.
//! - `supportsMcp` means the provider can receive Poracode MCP servers.
//! - `supportsSteering` means native prompt steering is accepted mid-turn.
//! - `supportsSessionResume` is the provider's default resume declaration.
//! - `hookSupported` means the adapter installs a Poracode CLI hook plugin.

use std::fmt;

use serde::{Deserialize, Serialize};

/// A declarative Class 1 ACP provider manifest.
///
/// Every field is required and unknown fields are refused, matching the
/// strict Zod schema the provider layer validates before export.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcpProviderManifest {
    /// Stable provider id (`qwen`, `acp-generic`, ...).
    pub id: String,
    /// Human-readable provider name.
    pub display_name: String,
    /// Executable that speaks ACP; empty when instances supply their own.
    pub binary: String,
    /// Static argument prefix selecting ACP mode.
    pub acp_args: Vec<String>,
    /// Whether the provider can receive Poracode MCP servers.
    pub supports_mcp: bool,
    /// Whether native mid-turn prompt steering is supported.
    pub supports_steering: bool,
    /// Whether the provider resumes sessions by default.
    pub supports_session_resume: bool,
    /// Whether the adapter installs a status hook plugin.
    pub hook_supported: bool,
}

impl AcpProviderManifest {
    /// Parse and validate one manifest from JSON.
    pub fn parse(json: &str) -> Result<Self, ManifestError> {
        let manifest: Self = serde_json::from_str(json)
            .map_err(|error| ManifestError::InvalidJson(error.to_string()))?;
        manifest.validate()?;
        Ok(manifest)
    }

    /// Parse and validate the provider layer's exported manifest array.
    /// Provider ids must be unique.
    pub fn parse_all(json: &str) -> Result<Vec<Self>, ManifestError> {
        let manifests: Vec<Self> = serde_json::from_str(json)
            .map_err(|error| ManifestError::InvalidJson(error.to_string()))?;
        let mut ids = std::collections::BTreeSet::new();
        for manifest in &manifests {
            manifest.validate()?;
            if !ids.insert(manifest.id.as_str()) {
                return Err(ManifestError::DuplicateProvider(manifest.id.clone()));
            }
        }
        Ok(manifests)
    }

    /// Validate the fields that must not be blank or carry NUL bytes.
    ///
    /// An empty `binary` is valid: the generic ACP driver's instances supply
    /// their executable at launch.
    pub fn validate(&self) -> Result<(), ManifestError> {
        validate_nonempty("id", &self.id)?;
        validate_nonempty("displayName", &self.display_name)?;
        validate_text("id", &self.id)?;
        validate_text("displayName", &self.display_name)?;
        validate_text("binary", &self.binary)?;
        for arg in &self.acp_args {
            validate_text("acpArgs", arg)?;
        }
        Ok(())
    }
}

/// Why a manifest was refused.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ManifestError {
    /// The document is not valid JSON for this schema.
    InvalidJson(String),
    /// A required text field is empty or whitespace-only.
    EmptyField(&'static str),
    /// A text field carries a NUL byte.
    NulByte(&'static str),
    /// The exported array lists the same provider id twice.
    DuplicateProvider(String),
}

impl fmt::Display for ManifestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidJson(message) => write!(f, "invalid ACP provider manifest: {message}"),
            Self::EmptyField(field) => write!(f, "{field} must not be empty"),
            Self::NulByte(field) => write!(f, "{field} must not contain a NUL byte"),
            Self::DuplicateProvider(id) => write!(f, "duplicate provider id {id:?}"),
        }
    }
}

impl std::error::Error for ManifestError {}

fn validate_nonempty(field: &'static str, value: &str) -> Result<(), ManifestError> {
    if value.trim().is_empty() {
        return Err(ManifestError::EmptyField(field));
    }
    Ok(())
}

fn validate_text(field: &'static str, value: &str) -> Result<(), ManifestError> {
    if value.contains('\0') {
        return Err(ManifestError::NulByte(field));
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    fn qwen_manifest_json() -> String {
        json!({
            "id": "qwen",
            "displayName": "Qwen Code",
            "binary": "qwen",
            "acpArgs": ["--acp"],
            "supportsMcp": true,
            "supportsSteering": false,
            "supportsSessionResume": true,
            "hookSupported": false
        })
        .to_string()
    }

    #[test]
    fn a_full_manifest_parses_and_round_trips() {
        let manifest = AcpProviderManifest::parse(&qwen_manifest_json()).expect("valid manifest");
        assert_eq!(manifest.id, "qwen");
        assert_eq!(manifest.display_name, "Qwen Code");
        assert_eq!(manifest.binary, "qwen");
        assert_eq!(manifest.acp_args, ["--acp"]);
        assert!(manifest.supports_mcp);
        assert!(!manifest.supports_steering);
        assert!(manifest.supports_session_resume);
        assert!(!manifest.hook_supported);

        let json = serde_json::to_string(&manifest).expect("serialize manifest");
        let reparsed: AcpProviderManifest = serde_json::from_str(&json).expect("reparse");
        assert_eq!(reparsed, manifest);
        assert!(json.contains("\"displayName\":\"Qwen Code\""), "{json}");
        assert!(json.contains("\"acpArgs\":[\"--acp\"]"), "{json}");
        assert!(json.contains("\"supportsMcp\":true"), "{json}");
        assert!(json.contains("\"hookSupported\":false"), "{json}");
    }

    #[test]
    fn the_generic_acp_driver_uses_an_empty_binary_sentinel() {
        let manifest = AcpProviderManifest::parse(
            r#"{
                "id": "acp-generic",
                "displayName": "Generic ACP",
                "binary": "",
                "acpArgs": [],
                "supportsMcp": true,
                "supportsSteering": false,
                "supportsSessionResume": false,
                "hookSupported": false
            }"#,
        )
        .expect("generic manifest");
        assert_eq!(manifest.binary, "");
        assert!(manifest.acp_args.is_empty());
    }

    #[test]
    fn every_mirrored_field_is_required_and_unknown_fields_are_refused() {
        for missing in [
            "id",
            "displayName",
            "binary",
            "acpArgs",
            "supportsMcp",
            "supportsSteering",
            "supportsSessionResume",
            "hookSupported",
        ] {
            let mut value: serde_json::Map<String, serde_json::Value> =
                serde_json::from_str(&qwen_manifest_json()).expect("object");
            value.remove(missing);
            let json = serde_json::Value::Object(value).to_string();
            assert!(
                matches!(
                    AcpProviderManifest::parse(&json),
                    Err(ManifestError::InvalidJson(_))
                ),
                "missing {missing} must be refused"
            );
        }
        match AcpProviderManifest::parse(
            r#"{
                "id": "qwen",
                "displayName": "Qwen Code",
                "binary": "qwen",
                "acpArgs": ["--acp"],
                "supportsMcp": true,
                "supportsSteering": false,
                "supportsSessionResume": true,
                "hookSupported": false,
                "model": "typo"
            }"#,
        ) {
            Err(ManifestError::InvalidJson(message)) => {
                assert!(message.contains("unknown field"), "{message}");
            }
            other => panic!("unknown field must be refused, got {other:?}"),
        }
        assert!(matches!(
            AcpProviderManifest::parse("{not json"),
            Err(ManifestError::InvalidJson(_))
        ));
    }

    #[test]
    fn the_exported_array_parses_and_duplicate_ids_are_refused() {
        let array = json!([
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
                "id": "gemini",
                "displayName": "Gemini",
                "binary": "gemini",
                "acpArgs": ["--acp", "--skip-trust"],
                "supportsMcp": true,
                "supportsSteering": false,
                "supportsSessionResume": true,
                "hookSupported": true
            }
        ])
        .to_string();
        let manifests = AcpProviderManifest::parse_all(&array).expect("manifest array");
        assert_eq!(manifests.len(), 2);
        assert_eq!(manifests[1].id, "gemini");

        let duplicate = json!([
            serde_json::from_str::<serde_json::Value>(&qwen_manifest_json()).expect("first"),
            serde_json::from_str::<serde_json::Value>(&qwen_manifest_json()).expect("second")
        ])
        .to_string();
        assert_eq!(
            AcpProviderManifest::parse_all(&duplicate),
            Err(ManifestError::DuplicateProvider("qwen".to_owned()))
        );
    }

    #[test]
    fn blank_ids_and_names_and_nul_bytes_are_refused() {
        let mut manifest = AcpProviderManifest::parse(&qwen_manifest_json()).expect("manifest");
        manifest.id = "  ".to_owned();
        assert_eq!(manifest.validate(), Err(ManifestError::EmptyField("id")));
        manifest.id = "qwen".to_owned();
        manifest.display_name = String::new();
        assert_eq!(
            manifest.validate(),
            Err(ManifestError::EmptyField("displayName"))
        );
        manifest.display_name = "Qwen Code".to_owned();
        manifest.binary = "qwen\0".to_owned();
        assert_eq!(manifest.validate(), Err(ManifestError::NulByte("binary")));
        manifest.binary = "qwen".to_owned();
        manifest.acp_args = vec!["--acp\0".to_owned()];
        assert_eq!(manifest.validate(), Err(ManifestError::NulByte("acpArgs")));
    }
}
