//! Registration of the providers whose ACP agents differ from the standard.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use poracode_supervisor::acp_client::{DroppedSessionCheck, Extension, SessionUpdate};
use serde_json::Value;

use super::super::detection::binary::parse_semver_triplet;
use super::ProviderEventSink;
use super::acp_config_options::FastBinding;
use super::acp_errors::SignInCheck;
use super::acp_modes::{ModeProfile, STANDARD};
use super::acp_questions::ElicitationShape;
use super::acp_steering::SteeringProfile;
use super::canonical_mapper::CanonicalTurnMapper;
use super::mcp_delivery::McpAssumption;
use super::session_follow::Outbox;
use super::{AcpClientCapabilities, ContentBlock, SessionUpdateKind};

/// Client services the agent may delegate to the host. Native filesystem
/// errors must survive reads of the provider's own session files.
///
/// Gemini CLI turns a "Resource not found" answer into the text
/// `[object Object]`, so it takes a file it is about to create for a broken one
/// and falls back to the shell.
pub(super) fn client_services(id: &str) -> AcpClientCapabilities {
    match id {
        "commandcode" => AcpClientCapabilities::default(),
        "gemini" | "kimi" => AcpClientCapabilities {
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

/// Names why a turn ended with no reply. It reads the end of the agent's
/// stderr, empty when there is none, and answers with the app's own words: the
/// text it reads is never shown.
pub(super) type EmptyResponseError = fn(stderr: &str) -> &'static str;

/// Agents that can silently return end_turn on a model or sign-in error.
pub(super) fn empty_response_error(id: &str) -> Option<EmptyResponseError> {
    match id {
        "gemini" => Some(super::gemini_acp::empty_response_error),
        "kimi" => Some(super::kimi_acp::empty_response_error),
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

/// Read per-prompt usage reported separately from the standard ACP sample.
pub(super) fn metadata_usage(provider: &str) -> Option<fn(&Value) -> Option<Value>> {
    match provider {
        "grok" => Some(super::grok_acp::metadata_usage),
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

/// Folders the provider's agent reads and writes through the host: relative to
/// a user's home, or the one a profile keeps in its own place.
pub(super) fn home_dirs(provider_id: &str, env: &BTreeMap<String, String>) -> Vec<String> {
    match provider_id {
        "grok" => {
            vec![super::grok_profile::profile_home(env).unwrap_or_else(|| ".grok".to_owned())]
        }
        _ => Vec::new(),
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
        "deepseek" => super::deepseek::MODES,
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
        "antigravity" => Some(Box::new(super::antigravity_acp::normalize_permission)),
        "commandcode" => Some(Box::new(super::commandcode_acp::question_from_input)),
        "fx" => Some(Box::new(super::fx_acp::file_approval_title)),
        "gemini" => {
            let plans = super::gemini_acp_shape::PlanFiles::of(config);
            Some(Box::new(move |request| {
                super::gemini_acp_shape::plan_request(&plans, request);
            }))
        }
        _ => None,
    }
}

/// Rewrites the config options an agent reports, before the host reads them.
pub(super) fn config_options(provider_id: &str) -> Option<fn(&mut serde_json::Value)> {
    match provider_id {
        "fx" => Some(super::fx_acp::config_options),
        _ => None,
    }
}

/// Agents whose new session names a current model it does not run: the first
/// selection is sent even when it matches. Copilot reports `auto` while it
/// uses the model saved in the user's CLI settings, which may be retired.
pub(super) fn misreports_first_model(provider_id: &str) -> bool {
    provider_id == "copilot"
}

/// Agents whose turn fails when they no longer list the picked model, instead
/// of running on whichever one they use. What Copilot lists follows the plan,
/// so a saved thread can name a model the account has lost.
pub(super) fn needs_listed_model(provider_id: &str) -> bool {
    provider_id == "copilot"
}

/// Agents that can keep the previous model or effort while accepting a new one:
/// a turn runs only once the reply shows the selection, and a refused thinking,
/// fast or context pick fails it too.
pub(super) fn confirms_selection(provider_id: &str) -> bool {
    provider_id == "commandcode"
}

/// Failures in a wording of the agent's own, beside the HTTP forms every agent
/// is read for.
pub(super) fn reply_error(provider_id: &str) -> Option<fn(&str) -> Option<String>> {
    match provider_id {
        "antigravity" => Some(super::antigravity_reply_errors::parse),
        _ => None,
    }
}

/// Reads an agent's messages outside the protocol.
pub(super) trait ExtensionReader: Send {
    fn notification(&mut self, method: &str, params: &Value) -> Extension;
    fn response(&mut self, method: &str, outcome: Result<Value, String>) -> Extension;

    /// `session/update` parameters the reader found on its own.
    fn ready(&mut self) -> Vec<Value> {
        Vec::new()
    }

    /// How to wake the session's worker once `ready` has something.
    fn wake_with(&mut self, _wake: super::session_follow::Wake) {}
}

/// What an agent with messages of its own needs: the `_meta` of `initialize`
/// that turns them on, their reader, and the update shape that shares its state.
pub(super) struct Extensions {
    pub(super) initialize_meta: Value,
    pub(super) reader: Box<dyn ExtensionReader>,
    pub(super) shape: UpdateShape,
}

pub(super) fn extensions(provider_id: &str) -> Option<Extensions> {
    match provider_id {
        "grok" => Some(super::grok_acp::extensions()),
        "qwen" => Some(super::qwen_acp_tasks::extensions()),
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
        "deepseek" => Some(Box::new(|update| {
            super::deepseek_acp_shape::describe(&mut update.payload);
            true
        })),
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
        "fx" => {
            let mut shape = super::fx_acp_shape::Shape::default();
            Some(Box::new(move |update| shape.update(&mut update.payload)))
        }
        "kimi" => {
            let mut shape = super::kimi_acp::Shape::default();
            Some(Box::new(move |update| shape.update(&mut update.payload)))
        }
        _ => None,
    }
}

/// Agents that report their sub-agents' work under session ids of their own.
/// Updates of any other session are ignored for the rest.
pub(super) fn reads_child_sessions(provider_id: &str) -> bool {
    provider_id == "grok"
}

/// Agents whose adapter shows their sub-agents' work itself: it names the call
/// each update belongs under, or the launch row and its result are all there
/// is. For the rest, what arrives while a launch call runs is taken to be its
/// sub-agent's.
pub(super) fn reports_sub_agent_work(provider_id: &str) -> bool {
    matches!(
        provider_id,
        "antigravity" | "commandcode" | "factory" | "fx" | "grok" | "kimi" | "qwen"
    )
}

/// Readies the project folder before the agent starts in it.
pub(super) fn prepare_workspace(provider_id: &str) -> Option<fn(&super::ProviderSessionConfig)> {
    match provider_id {
        "kimi" => Some(super::kimi_trust::trust_for_session),
        _ => None,
    }
}

/// Agents whose image support, as advertised, is that of another route than the
/// selected one: their images go as file links.
pub(super) fn links_image_attachments(provider_id: &str) -> bool {
    provider_id == "deepseek"
}

/// Whether the agent can read a file only when it is inside the project.
pub(super) fn reads_only_the_workspace(provider_id: &str) -> bool {
    provider_id == "commandcode" && super::commandcode_acp::WORKSPACE_LOCAL_ATTACHMENTS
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

/// How often a waiting prompt asks the watch, or the session's followed
/// files, while the agent is silent.
pub(super) fn reply_poll(provider_id: &str) -> Option<Duration> {
    match provider_id {
        "antigravity" | "kimi" => Some(Duration::from_millis(500)),
        "factory" => Some(Duration::from_millis(250)),
        _ => None,
    }
}

/// A reader of the files an agent keeps beside its session, for work it never
/// reports, and where what it finds waits for the worker.
pub(super) type Followed = (Box<dyn UpdateReader>, Arc<Outbox>);

pub(super) fn followed(
    manifest_id: &str,
    config: &super::ProviderSessionConfig,
) -> Option<Followed> {
    let outbox = Arc::new(Outbox::default());
    let reader: Box<dyn UpdateReader> = match manifest_id {
        "kimi" => Box::new(super::kimi_background::Reader::new(
            config,
            Arc::clone(&outbox),
        )),
        "factory" => Box::new(super::factory_transcripts::Reader::new(
            config,
            Arc::clone(&outbox),
        )),
        _ => return None,
    };
    Some((reader, outbox))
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

/// The launch flags a permission policy stands for.
pub(super) type PermissionFlags = fn(Option<&str>) -> &'static [&'static str];

/// Agents whose full access is a launch flag, so they approve every tool request
/// themselves. A session started with it never has a request answered by the
/// host, and a turn needing other flags starts the process again.
pub(super) fn permission_flags(provider_id: &str) -> Option<PermissionFlags> {
    match provider_id {
        "antigravity" => Some(super::antigravity_acp::launch_flags),
        "copilot" => Some(super::copilot_acp::launch_flags),
        _ => None,
    }
}

/// Flags only some CLI versions know; the others refuse to start with them.
pub(super) struct VersionedArgs {
    pub(super) since: (u32, u32, u32),
    pub(super) before: (u32, u32, u32),
    pub(super) args: &'static [&'static str],
}

/// The provider's flags the CLI about to run knows. Its version is read only
/// when there is something to decide.
pub(super) fn versioned_args(
    provider_id: &str,
    version: impl FnOnce() -> Option<String>,
) -> &'static [&'static str] {
    let gated = (provider_id == "qwen").then_some(&super::qwen_acp::RESTORE_QUESTION);
    gated
        .filter(|gated| {
            version()
                .and_then(|version| parse_semver_triplet(&version))
                .is_some_and(|version| version >= gated.since && version < gated.before)
        })
        .map_or(&[], |gated| gated.args)
}

/// Agents whose cancel reaches only a prompt in flight: stopping work they
/// started themselves takes ending the process, and the next turn resumes the
/// conversation in a new one.
pub(super) fn stop_ends_process(provider_id: &str) -> bool {
    provider_id == "factory"
}

/// The goal card changes a prompt asks for.
pub(super) type GoalCommand =
    fn(&str, &mut super::canonical_mapper::CanonicalTurnMapper, &dyn super::ProviderEventSink);

/// For agents whose `/goal` prompts are the record of their goal.
pub(super) fn goal_commands(provider_id: &str) -> Option<GoalCommand> {
    match provider_id {
        "antigravity" => Some(super::antigravity_reader::goal_command),
        _ => None,
    }
}

pub(super) fn sign_in_check(provider_id: &str) -> Option<SignInCheck> {
    match provider_id {
        "gemini" => Some(super::gemini_acp::rejected_sign_in),
        "kimi" => Some(super::kimi_acp::rejected_sign_in),
        "commandcode" => Some(super::commandcode_acp::rejected_sign_in),
        _ => None,
    }
}

/// How the agent's forms differ from the standard.
pub(super) fn elicitation_shape(provider_id: &str) -> Option<ElicitationShape> {
    (provider_id == "factory").then_some(super::factory_acp::ELICITATION)
}

/// Registry agents that are a built-in provider's own CLI get its behavior.
pub(super) fn registry_provider(provider_id: &str) -> Option<&'static str> {
    let agent = provider_id.strip_prefix("acp-generic:")?;
    (agent == super::factory_acp::REGISTRY_AGENT).then_some("factory")
}

/// Variables the ACP process needs, under whatever the thread sets itself.
pub(super) fn env(manifest_id: &str) -> &'static [(&'static str, &'static str)] {
    match manifest_id {
        "gemini" => super::gemini_acp::ENV,
        _ => &[],
    }
}

/// The live session a reader belongs to.
pub(super) struct ReaderSession<'a> {
    pub(super) config: &'a super::ProviderSessionConfig,
    pub(super) session_id: &'a str,
    pub(super) sink: std::sync::Arc<dyn ProviderEventSink>,
}

/// A provider's reading of updates the shared mapping cannot show in full.
pub(super) trait UpdateReader: Send {
    /// The session is open. A reader that reports between updates keeps the
    /// sink.
    fn attach(&mut self, _session: ReaderSession<'_>) {}

    /// Whether an update shows nothing because the reader already shows it
    /// another way, so it must not start a turn.
    fn swallows(&mut self, _update: &SessionUpdate) -> bool {
        false
    }

    /// A prompt is about to be sent.
    fn turn_started(&mut self) {}

    /// A turn completed as `state` and its rows are settled.
    fn turn_finished(
        &mut self,
        _state: &str,
        _mapper: &mut CanonicalTurnMapper,
        _sink: &dyn ProviderEventSink,
    ) {
    }

    /// The agent is gone; nothing it started is running any more.
    fn session_closing(&mut self) {}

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

    /// The agent carried out a prompt to the end.
    fn prompt_completed(
        &mut self,
        _prompt: &str,
        _mapper: &mut CanonicalTurnMapper,
        _sink: &dyn ProviderEventSink,
    ) {
    }

    /// Text of a stopped turn, which is not shown.
    fn read_muted(
        &mut self,
        _update: &SessionUpdate,
        _mapper: &mut CanonicalTurnMapper,
        _sink: &dyn ProviderEventSink,
    ) {
    }

    /// `session/update` parameters that belong before `update`.
    fn before(&mut self, _update: &SessionUpdate) -> Vec<Value> {
        Vec::new()
    }

    /// A turn is about to complete.
    fn turn_ended(&mut self, _mapper: &mut CanonicalTurnMapper, _sink: &dyn ProviderEventSink) {}
}

/// One per session, for providers that have a reading of their own.
pub(super) fn update_reader(manifest_id: &str) -> Option<Box<dyn UpdateReader>> {
    match manifest_id {
        "commandcode" => Some(Box::new(super::commandcode_acp::SubAgentSteps::default())),
        "deepseek" => Some(Box::new(super::deepseek_acp_shape::Goals::default())),
        "antigravity" => Some(Box::new(super::antigravity_reader::Reader::default())),
        "fx" => Some(Box::new(super::fx_acp_shape::Messages::default())),
        "qoder" => Some(Box::new(super::qoder_acp::Goals::default())),
        _ => None,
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
    fn an_unstated_policy_is_trusted_only_for_the_agent_that_declares_it() {
        let approves = |provider: &str, turn: serde_json::Value, launch: Option<&str>| {
            (modes(provider).host_approves)(&Posture::of_turn(Some(&turn), launch), &[])
        };
        assert!(approves("deepseek", json!({}), None));
        assert!(approves("deepseek", json!({"approvalPolicy": ""}), None));
        assert!(!approves("qwen", json!({}), None));
        for stated in ["default", "auto-review", "on-request"] {
            assert!(!approves(
                "deepseek",
                json!({"approvalPolicy": stated}),
                None
            ));
            assert!(!approves("deepseek", json!({}), Some(stated)));
        }
        assert!(!approves("deepseek", json!({"mode": "plan"}), None));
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
        for id in ["gemini", "kimi"] {
            let services = client_services(id);
            assert!(!services.fs_read && !services.fs_write && services.terminal);
        }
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

    #[test]
    fn declared_launch_capabilities_follow_their_conditions() {
        let old = || Some("0.21.9".to_owned());
        let new = || Some("qwen 0.22.0".to_owned());
        assert!(versioned_args("qwen", old).is_empty());
        assert_eq!(versioned_args("qwen", new), ["--restore-ask-user-question"]);
        assert!(versioned_args("qwen", || None).is_empty());
        assert!(versioned_args("qwen", || Some("1.0.0-preview.2".to_owned())).is_empty());
        assert!(versioned_args("kimi", new).is_empty());

        assert_eq!(
            registry_provider("acp-generic:factory-droid"),
            Some("factory")
        );
        assert_eq!(registry_provider("acp-generic:other"), None);

        let check = sign_in_check("commandcode");
        let rejected = |data: Value| check.and_then(|check| check("x", Some(&data)));
        assert_eq!(rejected(json!({"status": 401})), Some(true));
        assert_eq!(rejected(json!({"status": 500})), None);
        assert_eq!(rejected(Value::Null), None);
    }
}
