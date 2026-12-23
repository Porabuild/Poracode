//! Registration of the providers whose ACP agents differ from the standard.

use super::acp_modes::{ModeProfile, STANDARD};
use super::acp_steering::SteeringProfile;
use super::mcp_delivery::McpAssumption;
use super::{AcpClientCapabilities, ContentBlock, SessionUpdateKind};

/// Client services the agent may delegate to the host. Native filesystem
/// errors must survive reads of the provider's own session files.
pub(super) fn client_services(id: &str) -> AcpClientCapabilities {
    match id {
        "commandcode" => AcpClientCapabilities::default(),
        "kimi" => AcpClientCapabilities {
            terminal: true,
            ..Default::default()
        },
        _ => AcpClientCapabilities::all(),
    }
}

/// Qwen checks the exact project path against the native cwd saved in the transcript.
pub(super) fn session_cwd<'a>(id: &str, cwd: &'a str) -> std::borrow::Cow<'a, str> {
    let path = std::path::Path::new(cwd);
    if id == "qwen" && path.is_absolute() {
        return path
            .components()
            .collect::<std::path::PathBuf>()
            .to_string_lossy()
            .into_owned()
            .into();
    }
    cwd.into()
}

/// Sessions with native goal commands and goal tools projected as ACP edits.
pub(super) fn goals(id: &str) -> Option<super::qoder_acp::Goals> {
    (id == "qoder").then(super::qoder_acp::Goals::default)
}

/// Suppress control messages or late text without dropping tool completions and usage.
pub(super) fn hide_update(id: &str) -> fn(&SessionUpdateKind, bool) -> bool {
    match id {
        "gemini" => |kind, _| {
            matches!(kind, SessionUpdateKind::AgentMessageChunk(ContentBlock::Text {text})
                if text.trim_start().starts_with("[MODE_UPDATE]"))
        },
        "antigravity" => super::antigravity_acp::hide_after_interrupt,
        _ => |_, _| false,
    }
}

/// Agents that can silently return end_turn on a model or sign-in error.
pub(super) fn empty_response_error(id: &str) -> Option<&'static str> {
    match id {
        "gemini" => Some(
            "Gemini ended the turn without returning a response. Check authentication or quota and try again.",
        ),
        "kimi" => Some(
            "Kimi Code ended the turn without returning a response. Restart the thread and try again.",
        ),
        _ => None,
    }
}

pub(super) fn provider_usd(provider: &str) -> Option<fn(&serde_json::Value) -> Option<f64>> {
    match provider {
        "grok" => Some(|usage| {
            usage["costUsdTicks"]
                .as_f64()
                .or_else(|| usage["cost_usd_ticks"].as_f64())
                .map(|ticks| ticks / 10_000_000_000.0)
        }),
        _ => None,
    }
}

pub(super) fn usage(provider: &str) -> super::acp_usage::PromptUsage {
    use super::acp_usage::PromptUsage;
    match provider {
        "antigravity" | "fx" | "gemini" => PromptUsage::PerCall,
        "commandcode" => PromptUsage::Cumulative,
        _ => PromptUsage::CumulativeWithContext,
    }
}

pub(super) fn mcp(provider_id: &str) -> McpAssumption {
    match provider_id {
        "antigravity" => super::antigravity_acp::MCP,
        "factory" => super::factory_acp::MCP,
        "kimi" => super::kimi_acp::MCP,
        _ => McpAssumption::default(),
    }
}

pub(super) fn controls(id: &str) -> Option<super::acp_selection::Controls> {
    match id {
        "fx" => Some(super::fx_acp::CONTROLS),
        _ => super::super::detection::providers::acp_providers::session_model_id(id)
            .map(super::acp_selection::Controls::by_category),
    }
}

pub(super) fn launch_env(id: &str, policy: Option<&str>) -> super::BTreeMap<String, String> {
    let mut env = super::BTreeMap::new();
    if id == super::cursor_sdk::PROVIDER {
        for name in ["CURSOR_API_KEY", "GROK_BUILD_API_KEY", "CURSOR_AUTH_TOKEN"] {
            env.insert(name.to_owned(), String::new());
        }
    }
    if id == "fx" {
        env.insert(
            "FX_PERMISSION_MODE".to_owned(),
            super::fx_acp::permission(policy).to_owned(),
        );
    }
    env
}

pub(super) fn modes(manifest_id: &str) -> ModeProfile {
    match manifest_id {
        "commandcode" => super::commandcode_acp::MODES,
        "fx" => super::fx_acp::MODES,
        "kimi" => super::kimi_acp::MODES,
        _ => STANDARD,
    }
}

pub(super) fn steering(provider_id: &str) -> Option<SteeringProfile> {
    match provider_id {
        "antigravity" => Some(super::antigravity_acp::STEERING),
        "factory" => Some(super::factory_acp::STEERING),
        "devin" => Some(super::devin_steering::STEERING),
        "fx" => Some(super::fx_acp::STEERING),
        "kimi" => Some(super::kimi_acp::STEERING),
        _ => None,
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
    fn qwen_resume_matches_the_recorded_native_cwd() {
        let cwd = if cfg!(windows) {
            r"C:\work/sub\repo/"
        } else {
            "/work/./sub/repo/"
        };
        let expected = if cfg!(windows) {
            r"C:\work\sub\repo"
        } else {
            "/work/sub/repo"
        };
        assert_eq!(session_cwd("qwen", cwd), expected);
        assert_eq!(session_cwd("acp", cwd), cwd);
        assert_eq!(session_cwd("qwen", "/home/user/repo"), "/home/user/repo");
    }

    #[test]
    fn launches_preserve_native_permissions_and_suppress_background_updaters() {
        let with_defaults = |kind, policy| {
            let mut env = launch_env(kind, policy);
            super::super::super::detection_usage::apply_base_spawn_env(kind, &mut env);
            env
        };
        let env = with_defaults("fx", Some("ask"));
        assert_eq!(env["FX_PERMISSION_MODE"], "ask");
        assert_eq!(env["FX_AUTO_UPGRADE"], "0");
        assert_eq!(
            with_defaults("commandcode", None)["COMMANDCODE_SKIP_UPDATES"],
            "1"
        );
        assert_eq!(
            with_defaults("factory", None)["DROID_DISABLE_AUTO_UPDATE"],
            "true"
        );
        assert!(launch_env("acp-generic", None).is_empty());
        assert!(steering("antigravity").is_some_and(|profile| profile.accepts_non_text));
        assert!(steering("factory").is_some_and(|profile| !profile.accepts_non_text));
    }

    #[test]
    fn only_grok_reports_tick_costs() {
        let sample = serde_json::json!({"cost_usd_ticks": 5_000_000_000_u64});
        assert_eq!(
            provider_usd("grok").and_then(|read| read(&sample)),
            Some(0.5)
        );
        assert!(provider_usd("acp-generic").is_none());
    }

    #[test]
    fn provider_owned_io_is_not_delegated_to_the_client() {
        assert_eq!(
            client_services("commandcode"),
            AcpClientCapabilities::default()
        );
        let kimi = client_services("kimi");
        assert!(!kimi.fs_read && !kimi.fs_write && kimi.terminal);
        assert_eq!(client_services("acp-generic"), AcpClientCapabilities::all());
    }

    #[test]
    fn only_a_control_prefix_from_the_declaring_agent_is_hidden() {
        let message = |text: &str| {
            SessionUpdateKind::AgentMessageChunk(ContentBlock::Text { text: text.into() })
        };
        let echo = message("  [MODE_UPDATE] Default");
        assert!(hide_update("gemini")(&echo, false));
        assert!(!hide_update("gemini")(
            &message("Here is [MODE_UPDATE]"),
            false
        ));
        assert!(!hide_update("acp-generic")(&echo, true));
        let hidden = hide_update("antigravity");
        assert!(!hidden(&message("new turn"), false));
        assert!(hidden(&message("late message"), true));
        assert!(hidden(
            &SessionUpdateKind::AgentThoughtChunk(ContentBlock::text("late")),
            true
        ));
        assert!(!hidden(
            &SessionUpdateKind::Other("usage_update".to_owned()),
            true
        ));
    }

    #[test]
    fn steering_follows_what_the_agent_advertises() {
        let offers = |provider: &str, init: serde_json::Value| {
            let init = serde_json::from_value(init);
            let Ok(init) = init else {
                unreachable!("initialize result");
            };
            steering(provider)
                .filter(|profile| (profile.offered)(&init))
                .map(|profile| match profile.wire {
                    super::super::acp_steering::SteeringWire::Prompt(meta) => meta(),
                    super::super::acp_steering::SteeringWire::Extension { method, .. } => {
                        json!(method)
                    }
                })
        };
        let with_meta = |meta| json!({"protocolVersion":1,"agentCapabilities":{"_meta":meta}});
        let named = |name| json!({"protocolVersion":1,"agentInfo":{"name":name,"version":"1"}});
        assert_eq!(
            offers(
                "devin",
                with_meta(json!({"cognition.ai/midTurnPrompts":true}))
            ),
            Some(json!({}))
        );
        assert_eq!(offers("devin", with_meta(json!({}))), None);
        assert_eq!(
            offers(
                "factory",
                with_meta(json!({"factory":{"promptWhileRunning":true}}))
            ),
            Some(json!({"factory":{"delivery":"steer"}}))
        );
        assert_eq!(
            offers("fx", with_meta(json!({"fx":{"steering":true}}))),
            Some(json!({"fx":{"steer":true}}))
        );
        assert_eq!(
            offers("antigravity", named("Antigravity ACP Server")),
            Some(json!({}))
        );
        assert_eq!(offers("antigravity", named("other")), None);
        assert_eq!(
            offers(
                "kimi",
                json!({"protocolVersion":1,"_meta":{"steering":{"supported":true}}})
            ),
            Some(json!("_session/steering"))
        );
        assert_eq!(
            offers("kimi", with_meta(json!({"steering":{"supported":true}}))),
            None
        );
        for provider in ["factory", "fx", "antigravity", "qwen", "kimi"] {
            for older in [json!(null), json!({}), json!({"factory":true,"fx":1})] {
                assert_eq!(offers(provider, with_meta(older)), None, "{provider}");
            }
        }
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
