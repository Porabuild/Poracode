//! A session with a choice that is fixed when its process launches: a turn the
//! running process cannot take starts the process again first and resumes the
//! conversation.

use super::*;

pub(super) type Reopen =
    Box<dyn Fn(&ProviderSessionConfig) -> Result<Launched, String> + Send + Sync>;

/// Given what the process was launched with and a turn's settings, the launch
/// that turn needs, or `None` when the running process can take it.
pub(super) type Outdated = Arc<
    dyn Fn(&ProviderSessionConfig, Option<&Value>) -> Option<ProviderSessionConfig> + Send + Sync,
>;

/// One running process and what it fixed at launch.
pub(super) struct Launched {
    pub(super) session: Arc<StdioSessionHandle>,
    pub(super) outdated: Outdated,
    /// Set by a process that stopped itself, without reporting an exit,
    /// because it must not take another turn.
    pub(super) withdrawn: Arc<AtomicBool>,
}

pub(super) struct Relaunching {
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
    process: Launched,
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
    /// The process was ended, by this session or by itself.
    fn gone(&self) -> bool {
        self.retired || self.process.withdrawn.load(Ordering::Acquire)
    }
}

impl Relaunching {
    pub(super) fn new(process: Launched, config: ProviderSessionConfig, open: Reopen) -> Self {
        let session = &process.session;
        Self {
            open,
            provider_id: session.provider_id.clone(),
            thread_id: session.thread_id.clone(),
            lane: session.lane,
            sink: Arc::clone(&session.sink),
            starting: Mutex::new(()),
            state: Mutex::new(State {
                process,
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
        Arc::clone(&lock_unpoisoned(&self.state).process.session)
    }

    /// The launch a turn with these settings needs, if the running one is not
    /// it. The hook runs unlocked: it may read host settings.
    fn next_launch(&self, turn: Option<&Value>) -> Option<ProviderSessionConfig> {
        let (outdated, config, session, gone) = {
            let state = lock_unpoisoned(&self.state);
            (
                Arc::clone(&state.process.outdated),
                state.config.clone(),
                Arc::clone(&state.process.session),
                state.gone(),
            )
        };
        let next = outdated(&config, turn);
        if next.is_none() && !gone {
            return None;
        }
        let mut next = next.unwrap_or(config);
        next.resume_session_id = session.session_id();
        Some(next)
    }

    /// The process that can run a turn with these settings.
    fn session_for(
        &self,
        turn_id: Option<&str>,
        turn: Option<&Value>,
    ) -> Result<Arc<StdioSessionHandle>, String> {
        let _starting = lock_unpoisoned(&self.starting);
        if lock_unpoisoned(&self.state).closed {
            return Err("provider session is closed".to_owned());
        }
        let Some(next) = self.next_launch(turn) else {
            return Ok(self.current());
        };
        let old = {
            let mut state = lock_unpoisoned(&self.state);
            state.pending_turn = turn_id.map(str::to_owned);
            state.stop_pending = false;
            state.retired = true;
            Arc::clone(&state.process.session)
        };
        let opened = old.retire().and_then(|()| (self.open)(&next));
        let mut state = lock_unpoisoned(&self.state);
        match opened {
            Ok(process) => {
                let session = Arc::clone(&process.session);
                state.process = process;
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
        let session = self.session_for(Some(turn_id), config)?;
        // Held while queueing, so a Stop is either seen here or finds the turn.
        let mut state = lock_unpoisoned(&self.state);
        state.pending_turn = None;
        let stopped = std::mem::take(&mut state.stop_pending);
        session.enqueue_turn(turn_id, prompt, config, None, segments, stopped)
    }
}

impl ProviderSessionHandle for Relaunching {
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
        self.next_launch(Some(config)).is_some()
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
        if self.next_launch(config).is_some() {
            return Err("The new settings apply from the next turn.".to_owned());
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
            Arc::clone(&state.process.session)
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
        self.current().goal_fn.as_ref()?;
        // Resuming or editing a goal can start a turn.
        match self.session_for(None, None) {
            Ok(session) => session.control_goal(action, objective),
            Err(error) => Some(Err(error)),
        }
    }

    fn invoke_session_action(&self, action_id: &str, payload: &Value) -> Result<Value, String> {
        self.current().invoke_session_action(action_id, payload)
    }

    fn close(&self) -> Result<(), String> {
        lock_unpoisoned(&self.state).closed = true;
        let _starting = lock_unpoisoned(&self.starting);
        let (session, gone) = {
            let state = lock_unpoisoned(&self.state);
            (Arc::clone(&state.process.session), state.gone())
        };
        session.close()?;
        // A retired process reports nothing, so the session does.
        if gone {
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
