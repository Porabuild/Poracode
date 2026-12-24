//! The session handle for providers that speak over stdio.

use super::*;

pub(super) struct StdioSessionHandle {
    pub(super) codex_turns: Option<Arc<Mutex<BTreeMap<String, PendingCodexTurn>>>>,
    pub(super) provider_id: String,
    pub(super) thread_id: String,
    pub(super) session_id: Arc<Mutex<Option<String>>>,
    pub(super) lane: RuntimeLane,
    pub(super) tx: Mutex<Option<mpsc::Sender<WorkerCommand>>>,
    pub(super) worker: Mutex<Option<JoinHandle<()>>>,
    pub(super) broker: Arc<PendingRequestBroker>,
    pub(super) pipe_writer: ExecdPipeWriter,
    pub(super) cancel_fn: CancelSessionFn,
    pub(super) steer_fn: Option<SteerSessionFn>,
    /// See [`ProviderSessionHandle::steer_keeps_message`].
    pub(super) steer_keeps_message: bool,
    pub(super) rollback_fn: Option<RollbackSessionFn>,
    pub(super) create_anchor_fn: Option<CreateAnchorFn>,
    pub(super) restore_anchor_fn: Option<RestoreAnchorFn>,
    pub(super) goal_fn: Option<GoalSessionFn>,
    pub(super) voice: Option<Arc<CodexVoice>>,
    pub(super) active_turn_id: Mutex<Option<String>>,
    pub(super) cancel_requested: Arc<AtomicBool>,
    pub(super) acp_dispatch: Option<Arc<Mutex<AcpDispatch>>>,
    pub(super) acp_terminals: Option<Arc<AcpTerminalRegistry>>,
    pub(super) closed: AtomicBool,
    pub(super) exited_emitted: Arc<AtomicBool>,
    pub(super) sink: Arc<dyn ProviderEventSink>,
    pub(super) on_close_hook: Option<Box<dyn Fn() + Send + Sync>>,
}

impl StdioSessionHandle {
    /// Ends the process because another is about to carry the conversation on,
    /// so the session does not report that it exited.
    pub(super) fn retire(&self) -> Result<(), String> {
        self.exited_emitted.store(true, Ordering::Release);
        self.close()
    }

    pub(super) fn enqueue_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        claude_mcp: Option<Value>,
        segments: Option<&Value>,
        // Stopped before it could be queued: an ACP worker reports it
        // cancelled without giving it to the agent.
        stopped: bool,
    ) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("provider session is closed".to_owned());
        }
        if turn_id.trim().is_empty() || prompt.trim().is_empty() {
            return Err("turn_id and prompt must not be empty".to_owned());
        }
        let mut dispatch = self.acp_dispatch.as_deref().map(lock_unpoisoned);
        // A queued ACP turn must not clear Stop while its predecessor settles steers.
        if dispatch.is_none() {
            self.cancel_requested.store(false, Ordering::Release);
        }
        *lock_unpoisoned(&self.active_turn_id) = Some(turn_id.to_owned());
        let tx = lock_unpoisoned(&self.tx)
            .as_ref()
            .cloned()
            .ok_or_else(|| "provider session worker is stopped".to_owned())?;
        let settings = config
            .filter(|_| self.lane == RuntimeLane::CodexJsonRpc)
            .map(|config| Box::new(CodexPromptSettings::new(config)));
        let turn_config = config
            .filter(|_| {
                self.acp_dispatch.is_some()
                    || matches!(
                        self.lane,
                        RuntimeLane::DevinAcp | RuntimeLane::MuseMsp | RuntimeLane::PiJsonl
                    )
            })
            .and_then(Value::as_object)
            .map(|config| {
                Box::new(Value::Object(
                    [
                        "model",
                        "effort",
                        "reasoningEffort",
                        "fast",
                        "thinking",
                        "contextSize",
                        "approvalPolicy",
                        "mode",
                    ]
                    .into_iter()
                    .filter_map(|key| config.get(key).map(|value| (key.to_owned(), value.clone())))
                    .collect(),
                ))
            });
        if let Some(turns) = &self.codex_turns {
            lock_unpoisoned(turns).insert(turn_id.to_owned(), PendingCodexTurn::default());
        }
        if let Some(state) = dispatch.as_mut()
            && !stopped
        {
            state.queued.insert(turn_id.to_owned());
        }
        tx.send(WorkerCommand::Prompt {
            turn_id: turn_id.to_owned(),
            prompt: prompt.to_owned(),
            segments: segments
                .filter(|_| {
                    matches!(self.lane, RuntimeLane::CodexJsonRpc | RuntimeLane::PiJsonl)
                        || self.acp_dispatch.is_some()
                })
                .cloned(),
            settings,
            turn_config,
            claude_mcp,
        })
        .map_err(|_| {
            if let Some(state) = dispatch.as_mut() {
                state.queued.remove(turn_id);
            }
            if let Some(turns) = &self.codex_turns {
                lock_unpoisoned(turns).remove(turn_id);
            }
            "provider session worker exited".to_owned()
        })
    }
}

impl ProviderSessionHandle for StdioSessionHandle {
    fn invoke_session_action(&self, action_id: &str, payload: &Value) -> Result<Value, String> {
        let voice = self
            .voice
            .as_ref()
            .ok_or_else(|| format!("Unknown session action: {action_id}"))?;
        if self.closed.load(Ordering::Acquire) {
            return Err("provider session is closed".to_owned());
        }
        match action_id {
            "connect_voice" => voice.connect(&self.pipe_writer, payload),
            "disconnect_voice" => {
                let id = payload
                    .get("connectionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "connectionId is required".to_owned())?;
                voice.disconnect(&self.pipe_writer, id);
                Ok(Value::Null)
            }
            _ => Err(format!("Unknown session action: {action_id}")),
        }
    }

    fn control_goal(&self, action: &str, objective: Option<&str>) -> Option<Result<(), String>> {
        self.goal_fn.as_ref().map(|f| {
            if self.closed.load(Ordering::Acquire) {
                return Err("provider session is closed".to_owned());
            }
            f(action, objective)
        })
    }

    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    fn thread_id(&self) -> &str {
        &self.thread_id
    }

    fn session_id(&self) -> Option<String> {
        lock_unpoisoned(&self.session_id).clone()
    }

    fn lane(&self) -> RuntimeLane {
        self.lane
    }

    fn send_prompt(&self, turn_id: &str, prompt: &str) -> Result<(), String> {
        self.start_turn(turn_id, prompt, None)
    }

    fn start_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
    ) -> Result<(), String> {
        self.enqueue_turn(turn_id, prompt, config, None, None, false)
    }

    fn start_segmented_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        segments: Option<&Value>,
    ) -> Result<(), String> {
        self.enqueue_turn(turn_id, prompt, config, None, segments, false)
    }

    fn start_mcp_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: &Value,
        servers: &[UserMcpServer],
        builtins: &[McpServer],
        _segments: Option<&Value>,
    ) -> Result<(), String> {
        if self.lane != RuntimeLane::ClaudeStreamJson {
            return Err("This provider does not support live MCP updates.".to_owned());
        }
        let desired = super::super::claude_mcp::ClaudeMcpConfig::servers(builtins, servers)?;
        self.enqueue_turn(turn_id, prompt, Some(config), Some(desired), None, false)
    }

    fn supports_native_steer(&self) -> bool {
        self.steer_fn.is_some()
    }

    fn steer_keeps_message(&self) -> bool {
        self.steer_keeps_message
    }

    fn steer_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
    ) -> Result<(), String> {
        self.steer_segmented_turn(turn_id, prompt, config, None)
    }

    fn steer_segmented_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        segments: Option<&Value>,
    ) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("provider session is closed".to_owned());
        }
        if turn_id.trim().is_empty() || prompt.trim().is_empty() {
            return Err("turn_id and prompt must not be empty".to_owned());
        }
        // Steering a turn the agent started itself is an ordinary prompt.
        let self_started = self.acp_dispatch.as_deref().is_some_and(|dispatch| {
            lock_unpoisoned(dispatch).self_started.as_deref() == Some(turn_id)
        });
        if self_started {
            return self.start_segmented_turn(turn_id, prompt, config, segments);
        }
        let steer_fn = self
            .steer_fn
            .as_ref()
            .ok_or_else(|| "Native mid-turn steer is unsupported.".to_owned())?;
        let session_id = lock_unpoisoned(&self.session_id).clone();
        steer_fn(
            &self.pipe_writer,
            session_id.as_deref(),
            turn_id,
            prompt,
            config,
            segments,
        )
    }

    fn create_revert_anchor(&self, num_turns: u64) -> Result<Option<Value>, String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("provider session is closed".to_owned());
        }
        match &self.create_anchor_fn {
            Some(f) => f(num_turns),
            None => Ok(None),
        }
    }

    fn restore_revert_anchor(&self, anchor: &Value) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("provider session is closed".to_owned());
        }
        match &self.restore_anchor_fn {
            Some(f) => f(anchor),
            None => Err("This provider does not support revert anchors.".to_owned()),
        }
    }

    fn rollback(&self, num_turns: u64) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("provider session is closed".to_owned());
        }
        match &self.rollback_fn {
            Some(f) => f(num_turns),
            None => Err("This provider does not support conversation rollback.".to_owned()),
        }
    }

    fn cancel(&self) -> Result<(), String> {
        self.interrupt(None)
    }

    fn interrupt(&self, turn_id: Option<&str>) -> Result<(), String> {
        let mut dispatch = self.acp_dispatch.as_deref().map(lock_unpoisoned);
        let session_id = lock_unpoisoned(&self.session_id).clone();
        let active_turn = turn_id
            .map(str::to_owned)
            .or_else(|| lock_unpoisoned(&self.active_turn_id).clone());
        // ACP cancellation targets the entire session. Never send it for a queued or stale turn.
        if let Some(state) = dispatch.as_mut()
            && !active_turn.as_deref().is_some_and(|id| state.cancel(id))
        {
            return Ok(());
        }
        self.cancel_requested.store(true, Ordering::Release);
        if self.acp_dispatch.is_some() {
            self.broker.pause(false);
        } else if self.codex_turns.is_none() {
            self.broker.cancel_all();
        }
        let terminals = self
            .acp_terminals
            .as_ref()
            .map(|registry| registry.interrupt());
        let mut result = (self.cancel_fn)(
            &self.pipe_writer,
            session_id.as_deref(),
            active_turn.as_deref(),
        );
        drop(dispatch);
        // A self-started turn has no prompt to return, so the worker is told.
        if self.acp_dispatch.is_some()
            && let Some(tx) = lock_unpoisoned(&self.tx).as_ref()
        {
            let _ = tx.send(WorkerCommand::PipeReady);
        }
        if let Some(terminals) = terminals {
            // Keep each handle until release so a failed enqueue can be retried.
            for term in terminals {
                let handle = lock_unpoisoned(&term.handle).clone();
                if let Some(handle) = handle
                    && let Err(error) = handle.request_close()
                {
                    result = result.and(Err(error));
                }
            }
        }
        result
    }

    fn respond_server_request(&self, request_id: &str, response: Value) -> Result<(), String> {
        self.broker.resolve(request_id, response)
    }

    fn close(&self) -> Result<(), String> {
        let mut worker = lock_unpoisoned(&self.worker);
        if !self.closed.swap(true, Ordering::AcqRel) {
            self.broker.pause(true);
            if let Some(voice) = &self.voice {
                voice.shutdown();
            }
            if let Some(tx) = lock_unpoisoned(&self.tx).take() {
                let _ = tx.send(WorkerCommand::Close);
            }
            if let Some(hook) = &self.on_close_hook {
                hook();
            }
        }
        if !self.pipe_writer.close()? {
            return Err("Provider process retirement was not confirmed.".to_owned());
        }
        let join = worker.take();
        drop(worker);
        if let Some(worker) = join
            && worker.thread().id() != thread::current().id()
        {
            let _ = worker.join();
        }
        emit_session_exited_once(
            &self.exited_emitted,
            self.sink.as_ref(),
            &self.thread_id,
            None,
        );
        Ok(())
    }
}

impl Drop for StdioSessionHandle {
    fn drop(&mut self) {
        let _ = self.close();
    }
}
