//! Registration of the providers whose ACP agents differ from the standard.

use super::acp_modes::{ModeProfile, STANDARD};
use super::mcp_delivery::McpAssumption;

pub(super) fn mcp(provider_id: &str) -> McpAssumption {
    match provider_id {
        "antigravity" => super::antigravity_acp::MCP,
        "factory" => super::factory_acp::MCP,
        "kimi" => super::kimi_acp::MCP,
        _ => McpAssumption::default(),
    }
}

pub(super) fn modes(manifest_id: &str) -> ModeProfile {
    match manifest_id {
        "commandcode" => super::commandcode_acp::MODES,
        "fx" => super::fx_acp::MODES,
        "kimi" => super::kimi_acp::MODES,
        _ => STANDARD,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_supervisor::providers::acp_modes::Posture;
    use serde_json::json;

    fn resolve(provider: &str, config: &serde_json::Value, available: &[&str]) -> Option<String> {
        let available: Vec<_> = available.iter().map(|id| (*id).to_owned()).collect();
        (modes(provider).resolve)(&Posture::of_turn(Some(config), None), &available)
    }

    #[test]
    fn providers_name_their_own_modes() {
        let never = json!({"approvalPolicy":"never"});
        let trusted = json!({"approvalPolicy":"bypassPermissions"});
        let edit = json!({"approvalPolicy":"auto_edit"});
        for (provider, config, available, expected) in [
            (
                "kimi",
                &trusted,
                &["default", "auto", "yolo"][..],
                Some("auto"),
            ),
            (
                "commandcode",
                &never,
                &["default", "bypass"],
                Some("bypass"),
            ),
            (
                "commandcode",
                &edit,
                &["default", "auto-accept"],
                Some("auto-accept"),
            ),
            ("commandcode", &edit, &["default"], None),
            ("fx", &never, &["ask", "code"], Some("code")),
            (
                "fx",
                &json!({}),
                &["ask", "full-access"],
                Some("full-access"),
            ),
            ("fx", &edit, &["auto", "ask"], Some("auto")),
            ("qwen", &never, &["default", "yolo"], Some("yolo")),
        ] {
            assert_eq!(
                resolve(provider, config, available).as_deref(),
                expected,
                "{provider} {config}"
            );
        }
        let posture = Posture::of_turn(Some(&never), None);
        assert!(!(modes("kimi").host_approves)(&posture, &[]));
        assert!((modes("fx").host_approves)(&posture, &[]));
    }
}
