//! Registration of the providers whose ACP agents differ from the standard.

use std::time::Duration;

use poracode_supervisor::acp_client::{DroppedSessionCheck, SessionUpdate};

use super::ProviderEventSink;
use super::acp_config_options::FastBinding;
use super::acp_errors::SignInCheck;
use super::acp_modes::{ModeProfile, STANDARD};
use super::acp_steering::SteeringProfile;
use super::canonical_mapper::CanonicalTurnMapper;
use super::mcp_delivery::McpAssumption;

pub(super) fn mcp(provider_id: &str) -> McpAssumption {
    match provider_id {
        "antigravity" => super::antigravity_acp::MCP,
        "factory" => super::factory_acp::MCP,
        "kimi" => super::kimi_acp::MCP,
        _ => McpAssumption::default(),
    }
}

/// Home-relative folders the provider's agent reads and writes through the host.
pub(super) fn home_dirs(provider_id: &str) -> &'static [&'static str] {
    match provider_id {
        "grok" => &[".grok"],
        _ => &[],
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

/// The native select behind the fast toggle, for agents that do not advertise
/// it as a `true`/`false` pair.
pub(super) fn fast_binding(provider_id: &str) -> Option<FastBinding> {
    match provider_id {
        "devin" => Some(FastBinding {
            config_id: "speed",
            disabled: "standard",
            enabled: "fast",
        }),
        "fx" => Some(FastBinding {
            config_id: "fast",
            disabled: "false",
            enabled: "true",
        }),
        _ => None,
    }
}

/// Rewrites one tool call (an update or a permission request's) from the
/// provider's shape before it is read.
pub(super) fn tool_call_normalizer(provider_id: &str) -> Option<fn(&mut serde_json::Value)> {
    match provider_id {
        "kimi" => Some(super::kimi_acp::arguments_from_content),
        "qoder" => Some(super::qoder_acp::goal_from_synthetic_edit),
        _ => None,
    }
}

/// Rewrites a whole permission request from the provider's shape, before it is
/// read as a question or an approval.
pub(super) type PermissionShape = Box<dyn Fn(&mut serde_json::Value) + Send>;

pub(super) fn permission_normalizer(
    provider_id: &str,
    config: &super::ProviderSessionConfig,
) -> Option<PermissionShape> {
    match provider_id {
        "commandcode" => Some(Box::new(super::commandcode_acp::question_from_input)),
        "gemini" => {
            let plans = super::gemini_acp_shape::PlanFiles::of(config);
            Some(Box::new(move |request| {
                super::gemini_acp_shape::plan_request(&plans, request);
            }))
        }
        _ => None,
    }
}

/// Rewrites the session's updates before anything reads them; `false` drops
/// one.
pub(super) type UpdateShape =
    Box<dyn FnMut(&mut poracode_supervisor::acp_client::SessionUpdate) -> bool + Send>;

pub(super) fn update_shape(
    provider_id: &str,
    config: &super::ProviderSessionConfig,
) -> Option<UpdateShape> {
    match provider_id {
        "gemini" => {
            let plans = super::gemini_acp_shape::PlanFiles::of(config);
            let mut shape = super::gemini_acp_shape::Shape::new(plans);
            Some(Box::new(move |update| shape.update(&mut update.payload)))
        }
        "antigravity" => {
            let mut steps = super::antigravity_acp::PlanSteps::default();
            let mut names = super::antigravity_acp_shape::ToolNames::default();
            Some(Box::new(move |update| {
                if !steps.update(&mut update.payload) {
                    return false;
                }
                names.update(&mut update.payload);
                true
            }))
        }
        "kimi" => {
            let mut shape = super::kimi_acp::Shape::default();
            Some(Box::new(move |update| shape.update(&mut update.payload)))
        }
        "qwen" => {
            let mut shape = super::qwen_acp_shape::Shape::default();
            Some(Box::new(move |update| shape.update(&mut update.payload)))
        }
        "grok" => {
            let mut shape = super::grok_acp_shape::Shape::default();
            Some(Box::new(move |update| shape.update(update)))
        }
        _ => None,
    }
}

/// Readies the project folder before the agent starts in it.
pub(super) fn prepare_workspace(provider_id: &str) -> Option<fn(&super::ProviderSessionConfig)> {
    match provider_id {
        "kimi" => Some(super::kimi_trust::trust_for_session),
        _ => None,
    }
}

/// The model id for a fast toggle that is a model of its own.
pub(super) fn fast_model(provider_id: &str) -> Option<fn(&str, Option<bool>) -> String> {
    match provider_id {
        "grok" => Some(super::grok_acp::fast_model),
        _ => None,
    }
}

/// Watches a prompt for an agent that finishes its reply without answering it.
pub(super) trait ReplyWatch: Send {
    /// A prompt was sent.
    fn start(&mut self);
    /// An update from the session.
    fn observe(&mut self, update: &SessionUpdate);
    /// Whether the reply is over though the prompt is still open. It stays so
    /// until the next prompt.
    fn ended(&mut self) -> bool;
}

/// How often a waiting prompt asks the watch while the agent is silent.
pub(super) fn reply_poll(provider_id: &str) -> Option<Duration> {
    (provider_id == "antigravity").then_some(Duration::from_millis(500))
}

pub(super) fn reply_watch(
    provider_id: &str,
    config: &super::ProviderSessionConfig,
    session_id: &str,
) -> Option<Box<dyn ReplyWatch>> {
    match provider_id {
        "antigravity" => super::antigravity_turn_hold::TurnHold::new(config, session_id)
            .map(|watch| Box::new(watch) as Box<dyn ReplyWatch>),
        _ => None,
    }
}

/// How to recognize an agent that dropped a live session it can still reopen.
/// The session is then reopened and the prompt sent once more.
pub(super) fn dropped_session(provider_id: &str) -> Option<DroppedSessionCheck> {
    match provider_id {
        "antigravity" => Some(super::antigravity_acp::dropped_session),
        _ => None,
    }
}

/// Launch flags that make the agent approve every tool request itself. A session
/// started with them never has a request answered by the host, and moving into
/// or out of a full-bypass policy starts the process again.
pub(super) fn bypass_launch_args(provider_id: &str) -> &'static [&'static str] {
    match provider_id {
        "antigravity" => super::antigravity_acp::BYPASS_ARGS,
        _ => &[],
    }
}

/// The goal card changes a prompt asks for.
pub(super) type GoalCommand =
    fn(&str, &mut super::canonical_mapper::CanonicalTurnMapper, &dyn super::ProviderEventSink);

/// For agents whose `/goal` prompts are the record of their goal.
pub(super) fn goal_commands(provider_id: &str) -> Option<GoalCommand> {
    match provider_id {
        "qoder" => Some(super::acp_meta_tools::goal_command),
        "antigravity" => Some(super::antigravity_reader::goal_command),
        _ => None,
    }
}

pub(super) fn sign_in_check(provider_id: &str) -> Option<SignInCheck> {
    match provider_id {
        "gemini" => Some(super::gemini_acp::rejected_sign_in),
        _ => None,
    }
}

/// Variables the ACP process needs, under whatever the thread sets itself.
pub(super) fn env(manifest_id: &str) -> &'static [(&'static str, &'static str)] {
    match manifest_id {
        "gemini" => super::gemini_acp::ENV,
        _ => &[],
    }
}

/// A provider's reading of updates the shared mapping cannot show in full.
pub(super) trait UpdateReader: Send {
    /// Returns true when it has shown the update itself.
    fn read(
        &mut self,
        update: &SessionUpdate,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) -> bool;

    /// The running call an update belongs under, for a sub-agent whose calls
    /// arrive untagged.
    fn parent_of(
        &mut self,
        _update: &SessionUpdate,
        _mapper: &CanonicalTurnMapper,
    ) -> Option<String> {
        None
    }

    /// A turn is about to complete.
    fn turn_ended(&mut self, _mapper: &mut CanonicalTurnMapper, _sink: &dyn ProviderEventSink) {}
}

/// One per session, for providers that have a reading of their own.
pub(super) fn update_reader(manifest_id: &str) -> Option<Box<dyn UpdateReader>> {
    match manifest_id {
        "commandcode" => Some(Box::new(super::commandcode_acp::SubAgentSteps::default())),
        "antigravity" => Some(Box::new(super::antigravity_reader::Reader::default())),
        _ => None,
    }
}

pub(super) fn steering(provider_id: &str) -> Option<SteeringProfile> {
    match provider_id {
        "antigravity" => Some(super::antigravity_acp::STEERING),
        "factory" => Some(super::factory_acp::STEERING),
        "fx" => Some(super::fx_acp::STEERING),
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
    fn steering_follows_what_the_agent_advertises() {
        let offers = |provider: &str, init: serde_json::Value| {
            let init = serde_json::from_value(init);
            let Ok(init) = init else {
                unreachable!("initialize result");
            };
            steering(provider)
                .filter(|profile| (profile.offered)(&init))
                .map(|profile| (profile.request_meta)())
        };
        let with_meta = |meta| json!({"protocolVersion":1,"agentCapabilities":{"_meta":meta}});
        let named = |name| json!({"protocolVersion":1,"agentInfo":{"name":name,"version":"1"}});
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
        for provider in ["factory", "fx", "antigravity", "qwen"] {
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
