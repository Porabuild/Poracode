//! A session whose permission level is fixed by its launch flags: a turn that
//! asks for the other level starts the process again first and resumes the
//! conversation.

use super::acp_modes::is_full_bypass_policy;
use super::*;

pub(super) type Reopen =
    Box<dyn Fn(&ProviderSessionConfig) -> Result<Arc<StdioSessionHandle>, String> + Send + Sync>;

pub(super) struct BypassRelaunch {
    open: Reopen,
    provider_id: String,
    thread_id: String,
    lane: RuntimeLane,
    sink: Arc<dyn ProviderEventSink>,
    /// Held while the process is replaced or closed.
    starting: Mutex<()>,
    state: Mutex<State>,
    exited_emitted: AtomicBool,
}

struct State {
    session: Arc<StdioSessionHandle>,
    /// What the running process was launched with.
    config: ProviderSessionConfig,
    /// The process was ended and no replacement has started.
    retired: bool,
    /// The turn waiting for the replacement.
    pending_turn: Option<String>,
    stop_pending: bool,
    closed: bool,
}

impl State {
    fn policy_changes(&self, turn: &Value) -> Option<String> {
        let policy = turn["approvalPolicy"]
            .as_str()
            .filter(|policy| !policy.is_empty())?;
        (is_full_bypass_policy(Some(policy))
            != is_full_bypass_policy(self.config.approval_mode.as_deref()))
        .then(|| policy.to_owned())
    }

    /// The launch a turn with these settings needs, if the running one is not it.
    fn next_launch(&self, turn: Option<&Value>) -> Option<ProviderSessionConfig> {
        let policy = turn.and_then(|turn| self.policy_changes(turn));
        if policy.is_none() && !self.retired {
            return None;
        }
        let mut next = self.config.clone();
        next.resume_session_id = self.session.session_id();
        if policy.is_some() {
            next.approval_mode = policy;
        }
        Some(next)
    }
}

impl BypassRelaunch {
    pub(super) fn new(
        session: Arc<StdioSessionHandle>,
        config: ProviderSessionConfig,
        open: Reopen,
    ) -> Self {
        Self {
            open,
            provider_id: session.provider_id.clone(),
            thread_id: session.thread_id.clone(),
            lane: session.lane,
            sink: Arc::clone(&session.sink),
            starting: Mutex::new(()),
            state: Mutex::new(State {
                session,
                config,
                retired: false,
                pending_turn: None,
                stop_pending: false,
                closed: false,
            }),
            exited_emitted: AtomicBool::new(false),
        }
    }

    fn current(&self) -> Arc<StdioSessionHandle> {
        Arc::clone(&lock_unpoisoned(&self.state).session)
    }

    /// The process that can run a turn with these settings.
    fn session_for(
        &self,
        turn_id: &str,
        turn: Option<&Value>,
    ) -> Result<Arc<StdioSessionHandle>, String> {
        let _starting = lock_unpoisoned(&self.starting);
        let (old, next) = {
            let mut state = lock_unpoisoned(&self.state);
            if state.closed {
                return Err("provider session is closed".to_owned());
            }
            let Some(next) = state.next_launch(turn) else {
                return Ok(Arc::clone(&state.session));
            };
            state.pending_turn = Some(turn_id.to_owned());
            state.stop_pending = false;
            state.retired = true;
            (Arc::clone(&state.session), next)
        };
        let opened = old.retire().and_then(|()| (self.open)(&next));
        let mut state = lock_unpoisoned(&self.state);
        match opened {
            Ok(session) => {
                state.session = Arc::clone(&session);
                state.config = next;
                state.retired = false;
                Ok(session)
            }
            Err(error) => {
                state.pending_turn = None;
                Err(error)
            }
        }
    }

    fn run_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        segments: Option<&Value>,
    ) -> Result<(), String> {
        let session = self.session_for(turn_id, config)?;
        // Held while queueing, so a Stop is either seen here or finds the turn.
        let mut state = lock_unpoisoned(&self.state);
        state.pending_turn = None;
        let stopped = std::mem::take(&mut state.stop_pending);
        session.enqueue_turn(turn_id, prompt, config, None, segments, stopped)
    }
}

impl ProviderSessionHandle for BypassRelaunch {
    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    fn thread_id(&self) -> &str {
        &self.thread_id
    }

    fn session_id(&self) -> Option<String> {
        self.current().session_id()
    }

    fn lane(&self) -> RuntimeLane {
        self.lane
    }

    fn send_prompt(&self, turn_id: &str, prompt: &str) -> Result<(), String> {
        self.run_turn(turn_id, prompt, None, None)
    }

    fn start_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
    ) -> Result<(), String> {
        self.run_turn(turn_id, prompt, config, None)
    }

    fn start_segmented_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        segments: Option<&Value>,
    ) -> Result<(), String> {
        self.run_turn(turn_id, prompt, config, segments)
    }

    fn needs_relaunch(&self, config: &Value) -> bool {
        lock_unpoisoned(&self.state)
            .policy_changes(config)
            .is_some()
    }

    fn supports_native_steer(&self) -> bool {
        self.current().supports_native_steer()
    }

    fn steer_keeps_message(&self) -> bool {
        self.current().steer_keeps_message()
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
        if config.is_some_and(|config| self.needs_relaunch(config)) {
            return Err("The new permission level applies from the next turn.".to_owned());
        }
        self.current()
            .steer_segmented_turn(turn_id, prompt, config, segments)
    }

    fn cancel(&self) -> Result<(), String> {
        self.interrupt(None)
    }

    fn interrupt(&self, turn_id: Option<&str>) -> Result<(), String> {
        let session = {
            let mut state = lock_unpoisoned(&self.state);
            if let Some(pending) = &state.pending_turn {
                // Nothing runs yet; the turn is stopped once it is queued.
                if turn_id.is_none_or(|id| id == pending) {
                    state.stop_pending = true;
                }
                return Ok(());
            }
            Arc::clone(&state.session)
        };
        session.interrupt(turn_id)
    }

    fn respond_server_request(&self, request_id: &str, response: Value) -> Result<(), String> {
        self.current().respond_server_request(request_id, response)
    }

    fn create_revert_anchor(&self, num_turns: u64) -> Result<Option<Value>, String> {
        self.current().create_revert_anchor(num_turns)
    }

    fn restore_revert_anchor(&self, anchor: &Value) -> Result<(), String> {
        self.current().restore_revert_anchor(anchor)
    }

    fn rollback(&self, num_turns: u64) -> Result<(), String> {
        self.current().rollback(num_turns)
    }

    fn session_actions(&self) -> Vec<Value> {
        self.current().session_actions()
    }

    fn control_goal(&self, action: &str, objective: Option<&str>) -> Option<Result<(), String>> {
        self.current().control_goal(action, objective)
    }

    fn invoke_session_action(&self, action_id: &str, payload: &Value) -> Result<Value, String> {
        self.current().invoke_session_action(action_id, payload)
    }

    fn close(&self) -> Result<(), String> {
        lock_unpoisoned(&self.state).closed = true;
        let _starting = lock_unpoisoned(&self.starting);
        let (session, retired) = {
            let state = lock_unpoisoned(&self.state);
            (Arc::clone(&state.session), state.retired)
        };
        session.close()?;
        // A retired process reports nothing, so the session does.
        if retired {
            emit_session_exited_once(
                &self.exited_emitted,
                self.sink.as_ref(),
                &self.thread_id,
                None,
            );
        }
        Ok(())
    }
}
