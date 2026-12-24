//! What a Devin session reports, during a turn and between turns. A background
//! sub-agent works on after the turn that launched it and reports with no
//! prompt open.

use super::devin::transcript_update;
use super::*;

pub(super) struct DevinView {
    pub(super) shape: devin_acp_shape::Shape,
    pub(super) mapper: CanonicalTurnMapper,
    /// The turns the agent starts itself.
    pub(super) activity: acp_activity::SessionActivity,
    /// The session's config options as the agent last reported or confirmed
    /// them. A setting is only written when these show another value.
    pub(super) options: Value,
    sink: Arc<dyn ProviderEventSink>,
    terminals: Arc<AcpTerminalRegistry>,
    gate: Arc<Mutex<AcpDispatch>>,
    cancelled: Arc<AtomicBool>,
    session_id: String,
}

impl DevinView {
    pub(super) fn new(
        session_id: &str,
        mapper: CanonicalTurnMapper,
        sink: Arc<dyn ProviderEventSink>,
        terminals: Arc<AcpTerminalRegistry>,
        gate: Arc<Mutex<AcpDispatch>>,
        cancelled: Arc<AtomicBool>,
    ) -> Self {
        let bindings = acp_config_sync::ConfigBindings {
            fast: acp_profiles::fast_binding("devin"),
            model: Some(str::trim),
        };
        Self {
            shape: devin_acp_shape::Shape::default(),
            mapper,
            activity: acp_activity::SessionActivity::new(bindings, false, None),
            options: Value::Null,
            sink,
            terminals,
            gate,
            cancelled,
            session_id: session_id.to_owned(),
        }
    }

    /// Show one event of the turn a prompt opened.
    pub(super) fn show(&mut self, event: &DevinEvent) {
        if let Some(update) = self.read(event) {
            self.map(&update);
        }
    }

    /// Show what needs no transcript mapping and return the rest, with Devin's
    /// own fields read.
    fn read(&mut self, event: &DevinEvent) -> Option<SessionUpdate> {
        match event {
            DevinEvent::Error(err) => {
                self.mapper.emit_error(self.sink.as_ref(), &err.message);
                None
            }
            DevinEvent::SessionUpdate { kind, raw } if kind == "usage_update" => {
                if let Some(mut event) = acp_usage::context(&self.mapper.thread_id, raw) {
                    super::devin_acp_shape::split_occupancy(raw, &mut event["usage"]);
                    self.sink.on_runtime_event(event);
                }
                None
            }
            DevinEvent::SessionUpdate { kind, raw } if kind == "available_commands_update" => {
                if let Some(commands) = raw["availableCommands"].as_array() {
                    self.sink.on_slash_commands(Value::Array(
                        super::super::detection::acp_probe::map_acp_slash_commands(commands),
                    ));
                }
                None
            }
            DevinEvent::SessionUpdate { kind, raw }
                if kind == "current_mode_update" || kind == "config_option_update" =>
            {
                self.follow_settings(kind, raw);
                None
            }
            _ => transcript_update(&mut self.shape, &self.session_id, event),
        }
    }

    fn follow_settings(&mut self, kind: &str, raw: &Value) {
        let mut options = Some(std::mem::take(&mut self.options));
        self.activity.follow_settings(
            kind,
            raw,
            &mut acp_modes::SessionModes::new(None, None),
            &mut options,
            self.sink.as_ref(),
        );
        self.options = options.unwrap_or_default();
        if kind == "current_mode_update"
            && let Some(mode) = raw["currentModeId"].as_str()
        {
            set_current(&mut self.options, is_mode, &json!(mode));
        }
    }

    /// Adopt what the host's setting writes left, and show what the agent said
    /// about settings meanwhile. `written` is `None` after a failed write.
    pub(super) fn settle<R: Read, W: Write>(
        &mut self,
        client: &mut DevinClient<R, W>,
        written: Option<Value>,
    ) {
        let held = client.take_held_settings(&self.session_id);
        match written {
            Some(options) if held.is_empty() => self.options = options,
            // The response is newer than what was held, so it is what the
            // thread has to end up showing.
            Some(options) => {
                self.options = Value::Null;
                self.follow_settings("config_option_update", &json!({"configOptions": options}));
            }
            // Nothing cached can be trusted: the next turn writes every pick.
            None => {
                for event in &held {
                    self.read(event);
                }
                set_current(&mut self.options, |_| true, &Value::Null);
            }
        }
    }

    fn map(&mut self, update: &SessionUpdate) {
        // A row that outlived its turn takes its update and stays out of this
        // one.
        let detached = update.payload["toolCallId"]
            .as_str()
            .filter(|call| self.mapper.attach_call(call));
        if let SessionUpdateKind::ToolCall { tool_call_id }
        | SessionUpdateKind::ToolCallUpdate { tool_call_id } = &update.kind
        {
            let moved = self.activity.follow_plan_mode(
                tool_call_id,
                &update.payload,
                &mut acp_modes::SessionModes::new(None, None),
                None,
                self.sink.as_ref(),
            );
            // The call does not say which mode the agent is in now.
            if moved {
                set_current(&mut self.options, is_mode, &Value::Null);
            }
        }
        map_acp_session_update(
            update,
            &mut self.mapper,
            self.sink.as_ref(),
            &self.terminals,
        );
        if let Some(call) = detached {
            self.mapper.detach_call(call);
        }
    }

    /// Show one event that arrived with no prompt open.
    fn show_idle(&mut self, event: &DevinEvent) {
        let Some(update) = self.read(event) else {
            return;
        };
        // A background sub-agent's work is not the lead agent at work.
        let aside = update.payload["_meta"][acp_meta_tools::PARENT_CALL_META].is_string()
            || update.payload["toolCallId"].as_str().is_some_and(|call| {
                let is_update = matches!(update.kind, SessionUpdateKind::ToolCallUpdate { .. });
                self.mapper.acp_detached.contains_key(call)
                    || self.mapper.reports_ended_call(call, is_update)
            });
        if !aside {
            let chunk = matches!(
                update.kind,
                SessionUpdateKind::AgentMessageChunk(_) | SessionUpdateKind::AgentThoughtChunk(_)
            );
            if chunk && self.activity.muted {
                return;
            }
            if self.activity.starts_turn(&update) {
                if lock_unpoisoned(&self.gate).self_started.is_none() {
                    let turn = format!("turn-{}", Uuid::new_v4());
                    self.cancelled.store(false, Ordering::Release);
                    lock_unpoisoned(&self.gate).self_started = Some(turn.clone());
                    self.shape.turn_started();
                    self.mapper.emit_turn_started(self.sink.as_ref(), &turn);
                }
                self.activity.keep_open();
            }
        }
        self.map(&update);
    }

    /// Handle one line that arrived with no prompt open. False once the agent
    /// has closed the stream.
    pub(super) fn pump<R: Read, W: Write>(
        &mut self,
        client: &mut DevinClient<R, W>,
    ) -> Result<bool, DevinClientError> {
        let session_id = self.session_id.clone();
        client.pump_idle(&session_id, &mut |event| self.show_idle(event))
    }

    pub(super) fn complete_turn(&mut self, turn_id: &str, state: &str) {
        self.activity.muted = matches!(state, "cancelled" | "interrupted");
        if state == "failed" {
            self.sink
                .on_status_change(ThreadStatus::Error, ThreadAttention::Error);
        }
        self.mapper
            .emit_turn_completed(self.sink.as_ref(), turn_id, state);
        let mapper = &self.mapper;
        self.shape
            .turn_ended(|call| mapper.acp_detached.contains_key(call));
    }

    /// End the turn the agent started itself, if one is open.
    pub(super) fn end_self_started(&mut self, state: &str) {
        self.activity.quiet_at = None;
        let turn = lock_unpoisoned(&self.gate).self_started.take();
        if let Some(turn) = turn {
            self.complete_turn(&turn, state);
        }
    }

    /// The self-started turn has been quiet for long enough, unless a command
    /// is still running in it.
    pub(super) fn quiet(&mut self) {
        let in_command = self
            .mapper
            .acp_tools
            .values()
            .any(|(item_type, _)| *item_type == "command_execution");
        if in_command {
            self.activity.keep_open();
        } else {
            self.end_self_started("completed");
        }
    }

    /// The session is over: whatever still runs never reports.
    pub(super) fn close(&mut self) {
        let detached: Vec<String> = self.mapper.acp_detached.keys().cloned().collect();
        if detached.is_empty() {
            return;
        }
        for call in detached {
            self.mapper.attach_call(&call);
        }
        self.mapper.close_open_items(self.sink.as_ref(), true);
    }
}

fn is_mode(option: &Value) -> bool {
    option["category"] == "mode" || option["id"] == "mode"
}

fn set_current(options: &mut Value, which: impl Fn(&Value) -> bool, value: &Value) {
    for option in options.as_array_mut().into_iter().flatten() {
        if which(option)
            && let Some(option) = option.as_object_mut()
        {
            option.insert("currentValue".to_owned(), value.clone());
        }
    }
}
