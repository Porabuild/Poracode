//! What an ACP session reports, during a turn and between turns.
//!
//! Agents keep working after `session/prompt` returns: background commands
//! finish, sub-agents report, modes and commands change. Work that arrives
//! with no turn open gets a turn of its own, which ends once the agent has
//! been quiet for a while.

use super::*;

/// Silence that ends a turn the agent started itself.
const SELF_STARTED_QUIET: Duration = Duration::from_secs(20);
/// History replayed by `session/load` can trail its response.
const REPLAY_TAIL: Duration = Duration::from_millis(500);

/// Plan mode entered or left by a tool call, for agents that send no mode
/// update when their tools switch it.
#[derive(Default)]
struct PlanModeCalls {
    entering: HashSet<String>,
    leaving: HashSet<String>,
}

impl PlanModeCalls {
    /// Whether this update finishes entering (true) or leaving (false).
    fn observe(&mut self, id: &str, update: &Value) -> Option<bool> {
        let named = |names: [&str; 2]| {
            ["title", "kind"].iter().any(|key| {
                update[*key]
                    .as_str()
                    .is_some_and(|text| names.contains(&text.trim().to_lowercase().as_str()))
            })
        };
        if named(["enterplanmode", "enter_plan_mode"]) {
            self.entering.insert(id.to_owned());
        }
        if named(["exitplanmode", "exit_plan_mode"]) {
            self.leaving.insert(id.to_owned());
        }
        let status = update["status"].as_str()?;
        let done = status == "completed";
        if !done && !matches!(status, "failed" | "cancelled" | "canceled") {
            return None;
        }
        if self.entering.remove(id) {
            return done.then_some(true);
        }
        if !self.leaving.remove(id) {
            return None;
        }
        // Declining a plan can still end plan mode, and the reverse; the
        // result says which.
        let text = update["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| entry["content"]["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
            .to_lowercase();
        let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
        if ["plan mode remains active", "plan mode is still active"]
            .iter()
            .any(|phrase| text.contains(phrase))
        {
            return None;
        }
        let ended = [
            "exited plan mode",
            "plan mode deactivated",
            "plan mode exited",
        ]
        .iter()
        .any(|phrase| text.contains(phrase));
        (done || ended).then_some(false)
    }
}

/// Where one session update is applied.
pub(super) struct SessionView<'a> {
    pub(super) modes: &'a mut acp_modes::SessionModes,
    pub(super) options: &'a mut Option<Value>,
    pub(super) mapper: &'a mut CanonicalTurnMapper,
    pub(super) sink: &'a dyn ProviderEventSink,
    pub(super) terminals: &'a AcpTerminalRegistry,
}

pub(super) struct SessionActivity {
    bindings: acp_config_sync::ConfigBindings,
    replay_until: Option<Instant>,
    /// Set by a stopped turn: what the agent still says about it is dropped.
    pub(super) muted: bool,
    plan_calls: PlanModeCalls,
    /// The provider's own reading of updates, for rows the shared mapping cannot fill.
    pub(super) reader: Option<Box<dyn super::acp_profiles::UpdateReader>>,
    normalize_call: Option<fn(&mut Value)>,
    /// The provider's rewrite of every update.
    pub(super) shape: Option<super::acp_profiles::UpdateShape>,
    /// The only session whose updates belong here; `None` when the provider's
    /// shape sorts out those of its child sessions.
    pub(super) only_session: Option<String>,
    /// When the self-started turn counts as finished.
    pub(super) quiet_at: Option<Instant>,
    /// The provider's own wording of a failure it writes into its reply.
    pub(super) reply_error: Option<fn(&str) -> Option<String>>,
    /// A failure the open turn reported that way, and whether it is one that
    /// waiting cannot recover from. The turn then fails.
    surfaced: Option<bool>,
    /// Inferred nesting, for agents that do not report their sub-agents' work.
    pub(super) sub_agents: Option<acp_sub_agents::SubAgents>,
}

impl SessionActivity {
    pub(super) fn new(
        bindings: acp_config_sync::ConfigBindings,
        resumed: bool,
        normalize_call: Option<fn(&mut Value)>,
    ) -> Self {
        Self {
            bindings,
            replay_until: resumed.then(|| Instant::now() + REPLAY_TAIL),
            muted: false,
            plan_calls: PlanModeCalls::default(),
            reader: None,
            normalize_call,
            shape: None,
            only_session: None,
            quiet_at: None,
            reply_error: None,
            surfaced: None,
            sub_agents: None,
        }
    }

    /// Whether the open turn has reported a failure in its reply.
    pub(super) fn failed(&self) -> bool {
        self.surfaced.is_some()
    }

    /// Whether it is a failure the agent will not get past.
    pub(super) fn fatal(&self) -> bool {
        self.surfaced == Some(true)
    }

    fn surface_error(&mut self, text: &str, view: &mut SessionView<'_>) -> bool {
        let Some(message) = acp_errors::api_error_reply(text)
            .or_else(|| self.reply_error.and_then(|parse| parse(text)))
        else {
            return false;
        };
        let fatal = acp_errors::is_fatal_quota(&message);
        self.surfaced = Some(fatal || self.fatal());
        view.mapper.close_assistant(view.sink);
        view.mapper.close_reasoning(view.sink);
        view.mapper.emit_error(view.sink, &message);
        true
    }

    pub(super) fn publish_controls(&self, sink: &dyn ProviderEventSink, options: Option<&Value>) {
        if let Some(inventory) = acp_config_options::inventory(options, self.bindings.fast) {
            sink.on_session_config_options(inventory);
        }
    }

    fn replaying(&self) -> bool {
        self.replay_until
            .is_some_and(|until| Instant::now() < until)
    }

    pub(super) fn accepts(&self, update: &SessionUpdate) -> bool {
        self.only_session
            .as_ref()
            .is_none_or(|session| *session == update.session_id)
    }

    /// Whether an update arriving with no turn open is the agent working.
    pub(super) fn starts_turn(&mut self, update: &SessionUpdate) -> bool {
        // A sub-agent's own steps are not the agent at work.
        let nested = !update.payload["_meta"][acp_meta_tools::PARENT_CALL_META].is_null();
        if self.replaying() || !self.accepts(update) || nested {
            return false;
        }
        if self
            .reader
            .as_mut()
            .is_some_and(|reader| reader.swallows(update))
        {
            return false;
        }
        let muted = self.muted && update.payload["_meta"][acp_meta_tools::FOLLOWED_META] != true;
        let status = update.payload["status"].as_str();
        match &update.kind {
            SessionUpdateKind::AgentMessageChunk(block) => {
                !muted && !matches!(block, ContentBlock::Text { text } if text.is_empty())
            }
            SessionUpdateKind::AgentThoughtChunk(_) => !muted,
            SessionUpdateKind::ToolCall { .. } | SessionUpdateKind::ToolCallUpdate { .. } => {
                !matches!(status, Some("completed" | "failed"))
            }
            SessionUpdateKind::Other(kind) => kind == "plan" || kind == "plan_update",
        }
    }

    /// What follows a prompt is its answer. Updates carry no turn id, so
    /// history still arriving by then cannot be told apart.
    pub(super) fn end_replay(&mut self) {
        self.replay_until = None;
    }

    /// Lets the provider's reader release what it held for the turn.
    pub(super) fn turn_ended(
        &mut self,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        if let Some(reader) = &mut self.reader {
            reader.turn_ended(mapper, sink);
        }
    }

    pub(super) fn turn_started(&mut self) {
        self.surfaced = None;
        if let Some(reader) = &mut self.reader {
            reader.turn_started();
        }
    }

    /// Ends a turn that ran, then lets the provider's reader settle with it.
    pub(super) fn complete_turn(
        &mut self,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
        turn_id: &str,
        state: &str,
    ) {
        let state = if self.surfaced.take().is_some() {
            "failed"
        } else {
            state
        };
        // The thread would otherwise read as idle once the turn ends.
        if state == "failed" {
            sink.on_status_change(ThreadStatus::Error, ThreadAttention::Error);
        }
        mapper.emit_turn_completed(sink, turn_id, state);
        if let Some(sub_agents) = &mut self.sub_agents {
            sub_agents.turn_ended();
        }
        if let Some(reader) = &mut self.reader {
            reader.turn_finished(state, mapper, sink);
        }
    }

    pub(super) fn session_closing(&mut self) {
        if let Some(reader) = &mut self.reader {
            reader.session_closing();
        }
    }

    /// Lets the provider's reader act on a prompt the agent carried out.
    pub(super) fn prompt_completed(
        &mut self,
        prompt: &str,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        if let Some(reader) = &mut self.reader {
            reader.prompt_completed(prompt, mapper, sink);
        }
    }

    pub(super) fn keep_open(&mut self) {
        self.quiet_at = Some(Instant::now() + SELF_STARTED_QUIET);
    }

    /// Folds a mode or option change the agent reports into the thread's
    /// config. Returns whether the update was one.
    pub(super) fn follow_settings(
        &self,
        kind: &str,
        payload: &Value,
        modes: &mut acp_modes::SessionModes,
        options: &mut Option<Value>,
        sink: &dyn ProviderEventSink,
    ) -> bool {
        match kind {
            "config_option_update" => {
                let next = &payload["configOptions"];
                if !next.is_array() {
                    return true;
                }
                let apply =
                    acp_config_sync::changed_controls(options.as_ref(), Some(next), self.bindings);
                *options = Some(next.clone());
                self.publish_controls(sink, options.as_ref());
                if !self.replaying() {
                    let available = modes.available(options.as_ref());
                    sink.update_config(&mut |config| apply(config, &available));
                }
            }
            "current_mode_update" => {
                if !self.replaying()
                    && let Some(mode) = payload["currentModeId"].as_str()
                    && !modes.is_current(mode)
                {
                    modes.current = Some(mode.to_owned());
                    let available = modes.available(options.as_ref());
                    sink.update_config(&mut |config| {
                        acp_config_sync::apply_mode(config, mode, &available);
                    });
                }
            }
            _ => return false,
        }
        true
    }

    /// Follows plan mode entered or left by a tool call. True when the call
    /// moved the agent's mode.
    pub(super) fn follow_plan_mode(
        &mut self,
        call_id: &str,
        payload: &Value,
        modes: &mut acp_modes::SessionModes,
        options: Option<&Value>,
        sink: &dyn ProviderEventSink,
    ) -> bool {
        let Some(entered) = self.plan_calls.observe(call_id, payload) else {
            return false;
        };
        let available = modes.available(options);
        modes.current = entered.then(|| {
            acp_modes::offered(&available, &["plan", "architect"])
                .unwrap_or_else(|| "plan".to_owned())
        });
        sink.update_config(&mut |config| {
            if entered {
                config.insert("mode".to_owned(), json!("plan"));
            } else if config.get("mode").is_some_and(|mode| mode == "plan") {
                config.insert("mode".to_owned(), json!("agent"));
            }
        });
        true
    }

    pub(super) fn apply(&mut self, update: &SessionUpdate, mut view: SessionView<'_>) {
        if !self.accepts(update) {
            return;
        }
        let shaped;
        let update = match self.shape.as_mut() {
            Some(shape) => {
                let mut next = update.clone();
                if !shape(&mut next) {
                    return;
                }
                shaped = next;
                &shaped
            }
            None => update,
        };
        let kind = update.payload["sessionUpdate"].as_str().unwrap_or("");
        if kind == "available_commands_update" {
            if let Some(commands) = update.payload["availableCommands"].as_array() {
                view.sink.on_slash_commands(Value::Array(
                    super::super::detection::acp_probe::map_acp_slash_commands(commands),
                ));
            }
            return;
        }
        if self.follow_settings(kind, &update.payload, view.modes, view.options, view.sink) {
            return;
        }
        if self.replaying() {
            return;
        }
        match &update.kind {
            SessionUpdateKind::AgentMessageChunk(ContentBlock::Text { text })
                if !self.muted && self.surface_error(text, &mut view) =>
            {
                return;
            }
            SessionUpdateKind::AgentMessageChunk(_) | SessionUpdateKind::AgentThoughtChunk(_)
                if self.muted && update.payload["_meta"][acp_meta_tools::FOLLOWED_META] != true =>
            {
                if let Some(reader) = &mut self.reader {
                    reader.read_muted(update, view.mapper, view.sink);
                }
                return;
            }
            SessionUpdateKind::ToolCall { tool_call_id }
            | SessionUpdateKind::ToolCallUpdate { tool_call_id } => {
                let options = view.options.as_ref();
                self.follow_plan_mode(
                    tool_call_id,
                    &update.payload,
                    view.modes,
                    options,
                    view.sink,
                );
            }
            _ => {}
        }
        let nested;
        let update = match self
            .reader
            .as_mut()
            .and_then(|reader| reader.parent_of(update, view.mapper))
        {
            Some(parent) => {
                let mut next = update.clone();
                next.payload["_meta"][acp_meta_tools::PARENT_CALL_META] = json!(parent);
                nested = next;
                &nested
            }
            None => update,
        };
        let earlier = self
            .reader
            .as_mut()
            .map_or_else(Vec::new, |reader| reader.before(update));
        for params in &earlier {
            if let Ok(earlier) = parse_session_update(params) {
                self.apply(
                    &earlier,
                    SessionView {
                        modes: &mut *view.modes,
                        options: &mut *view.options,
                        mapper: &mut *view.mapper,
                        sink: view.sink,
                        terminals: view.terminals,
                    },
                );
            }
        }
        if self
            .reader
            .as_mut()
            .is_some_and(|reader| reader.read(update, view.mapper, view.sink))
        {
            return;
        }
        // Arguments read from content never replace ones already reported:
        // later content is the call's output.
        let normalized = self.normalize_call.and_then(|normalize| {
            let id = update.payload["toolCallId"].as_str()?;
            if lock_unpoisoned(&view.mapper.acp_call_args).contains_key(id) {
                return None;
            }
            let mut normalized = update.clone();
            normalize(&mut normalized.payload);
            Some(normalized)
        });
        // A command whose turn ended takes its update and stays out of the turn.
        let detached = match &update.kind {
            SessionUpdateKind::ToolCall { tool_call_id }
            | SessionUpdateKind::ToolCallUpdate { tool_call_id } => view
                .mapper
                .attach_call(tool_call_id)
                .then_some(tool_call_id),
            _ => None,
        };
        let shown = normalized.as_ref().unwrap_or(update);
        match &mut self.sub_agents {
            Some(sub_agents) => {
                let mut shown = shown.clone();
                let placement = sub_agents.place(&mut shown, view.mapper);
                if !placement.drop {
                    sub_agents.before(&shown, view.mapper, view.sink);
                    let counted =
                        acp_sub_agents::SubAgents::steps(&placement, view.mapper, view.sink);
                    map_acp_session_update(&shown, view.mapper, &counted, view.terminals);
                    let opened = counted.opened();
                    sub_agents.after(&shown, &placement, opened, view.mapper, view.sink);
                }
            }
            None => map_acp_session_update(shown, view.mapper, view.sink, view.terminals),
        }
        if let Some(id) = detached {
            view.mapper.detach_call(id);
        }
        // Some agents put the provider's failure in a failed call's result.
        if update.payload["status"] == "failed"
            && let Some(text) = failed_call_text(&update.payload)
        {
            self.surface_error(&text, &mut view);
        }
    }
}

fn failed_call_text(update: &Value) -> Option<String> {
    let text = |value: &Value| {
        value
            .as_str()
            .filter(|text| !text.trim().is_empty())
            .map(str::to_owned)
    };
    let output = &update["rawOutput"];
    text(output)
        .or_else(|| {
            ["message", "error", "text", "content"]
                .iter()
                .find_map(|key| text(&output[*key]))
        })
        .or_else(|| {
            update["content"]
                .as_array()?
                .iter()
                .find_map(|entry| text(&entry["content"]["text"]))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_mode_tool_calls_are_followed_across_their_updates() {
        let mut calls = PlanModeCalls::default();
        let mut step = |id: &str, update: Value| calls.observe(id, &update);
        let result = |status: &str, text: &str| json!({"status":status, "content":[{"type":"content", "content":{"text":text}}]});
        assert_eq!(
            step("a", json!({"title":"EnterPlanMode", "status":"pending"})),
            None
        );
        assert_eq!(step("a", json!({"status":"completed"})), Some(true));
        assert_eq!(step("b", json!({"title":"ExitPlanMode"})), None);
        assert_eq!(
            step("b", result("completed", "Plan mode remains active.")),
            None
        );
        step("c", json!({"kind":"exit_plan_mode"}));
        assert_eq!(
            step("c", result("failed", "Plan mode deactivated.")),
            Some(false)
        );
        step("d", json!({"title":"enter_plan_mode"}));
        assert_eq!(step("d", json!({"status":"failed"})), None);
    }
}
