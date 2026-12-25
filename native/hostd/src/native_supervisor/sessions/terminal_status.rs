//! Turning what the PTY owner reports about a running CLI into thread status.

use super::super::detection::capabilities::strip_ansi;
use super::super::detection::status_cache::read_status_cache_at;
use super::super::providers::{OscStatusFn, ScreenConfigFn, TerminalState, terminal_provider};
use super::*;
use std::time::Instant;

/// How long a CLI has to report that Esc or Ctrl+C ended its turn. Several
/// never do: Claude runs no hook for it, and Codex only stops its spinner.
const INTERRUPT_GRACE: Duration = Duration::from_millis(1_200);

/// Status changes a terminal is still waiting for.
#[derive(Default)]
pub(super) struct TerminalClock {
    /// A screen pattern said the CLI is busy in the chunk being delivered.
    screen_busy: bool,
    /// When a `working` terminal that stays silent becomes idle.
    quiet_at: Option<Instant>,
    /// A thread is waiting for the deadline.
    waiting: bool,
    /// A screen reading that applies unless a contrary one arrives first.
    pending: Option<(TerminalState, Instant)>,
    changed_at: Option<Instant>,
    /// The launch carried a prompt, so the CLI may start out busy.
    prompted: bool,
    /// The CLI reports its program status, so its title no longer counts: a
    /// spinner can go on after the turn.
    reports_program_status: bool,
}

impl TerminalClock {
    pub(super) fn new(prompted: bool) -> Self {
        Self {
            prompted,
            ..Self::default()
        }
    }

    pub(super) fn note_screen_state(&mut self, (status, _): TerminalState) {
        self.screen_busy |= status != ThreadStatus::Idle;
    }
}

/// Whether the CLI's hooks are now the only source of `status`.
fn hooks_decide(session: &LiveThreadSession, status: ThreadStatus) -> bool {
    session.has_cli_hook_plugin_activity
        && !terminal_provider(&session.provider_id)
            .is_some_and(|terminal| (terminal.status.heeded_when_hooked)(status))
}

/// Start over the silence allowed after a chunk of output.
pub(super) fn note_terminal_output(
    inner: &Arc<ThreadSessionInner>,
    session: &mut LiveThreadSession,
    silence: Option<Duration>,
) {
    let working =
        session.status == ThreadStatus::Working && !hooks_decide(session, ThreadStatus::Idle);
    let Some(term) = session.terminal.as_mut() else {
        return;
    };
    let busy = std::mem::take(&mut term.clock.screen_busy);
    term.clock.quiet_at = silence
        .filter(|_| working && !busy)
        .map(|silence| Instant::now() + silence);
    if term.clock.quiet_at.is_none() || term.clock.waiting {
        return;
    }
    term.clock.waiting = true;
    let inner = Arc::downgrade(inner);
    let thread_id = session.thread_id.clone();
    let generation = session.generation;
    let waiter = std::thread::Builder::new()
        .name("terminal-silence".into())
        .spawn(move || {
            while let Some(wait) = inner
                .upgrade()
                .and_then(|inner| inner.settle_silent_terminal(&thread_id, generation))
            {
                std::thread::sleep(wait);
            }
        });
    if let Err(error) = waiter {
        term.clock.waiting = false;
        eprintln!("Cannot watch for a silent terminal: {error}");
    }
}

/// An interrupt typed into a terminal, until the CLI's state is known again.
#[derive(Default)]
pub(super) struct TerminalInterrupt {
    pending: Option<Uuid>,
    /// When the screen last told the CLI's state.
    screen_read_at: Option<Instant>,
}

impl TerminalInterrupt {
    pub(super) fn settled_by_hook(&mut self) {
        self.pending = None;
    }
}

impl ThreadSessionInner {
    /// Show the thread as idle if an interrupt typed just now stops the CLI
    /// without a report.
    pub(super) fn watch_terminal_interrupt(self: &Arc<Self>, thread_id: &str) {
        let id = Uuid::new_v4();
        let generation = {
            let mut guard = lock_unpoisoned(&self.state);
            let Some(session) = guard.sessions.get_mut(thread_id) else {
                return;
            };
            session.terminal_interrupt.pending = Some(id);
            session.generation
        };
        let inner = Arc::downgrade(self);
        let thread_id = thread_id.to_owned();
        std::thread::spawn(move || {
            std::thread::sleep(INTERRUPT_GRACE);
            if let Some(inner) = inner.upgrade() {
                inner.settle_terminal_interrupt(&thread_id, generation, id);
            }
        });
    }

    fn settle_terminal_interrupt(
        &self,
        thread_id: &str,
        generation: ExecutionGeneration,
        id: Uuid,
    ) {
        let event = {
            let mut guard = lock_unpoisoned(&self.state);
            let Some(session) = guard.sessions.get_mut(thread_id) else {
                return;
            };
            let interrupt = &mut session.terminal_interrupt;
            if session.generation != generation || interrupt.pending != Some(id) {
                return;
            }
            interrupt.pending = None;
            // A CLI that ignored the key keeps its spinner turning.
            let read_lately = interrupt
                .screen_read_at
                .is_some_and(|at| at.elapsed() < INTERRUPT_GRACE / 2);
            let still_reports = read_lately && !hooks_decide(session, ThreadStatus::Working);
            let busy = matches!(
                session.status,
                ThreadStatus::Working | ThreadStatus::NeedsApproval | ThreadStatus::NeedsReply
            );
            if still_reports || !busy {
                return;
            }
            self.set_terminal_state(session, (ThreadStatus::Idle, ThreadAttention::None))
        };
        self.publish_thread_state(&event);
    }

    /// Show a terminal idle once its silence has lasted. Returns how much
    /// longer to wait, or `None` when there is nothing left to watch.
    fn settle_silent_terminal(
        &self,
        thread_id: &str,
        generation: ExecutionGeneration,
    ) -> Option<Duration> {
        let event = {
            let mut guard = lock_unpoisoned(&self.state);
            let session = guard
                .sessions
                .get_mut(thread_id)
                .filter(|session| session.generation == generation)?;
            let clock = &mut session.terminal.as_mut()?.clock;
            let left = clock
                .quiet_at
                .map(|at| at.saturating_duration_since(Instant::now()));
            if let Some(left) = left.filter(|left| !left.is_zero()) {
                return Some(left);
            }
            clock.waiting = false;
            clock.quiet_at.take()?;
            if session.status != ThreadStatus::Working || hooks_decide(session, ThreadStatus::Idle)
            {
                return None;
            }
            self.set_terminal_state(session, (ThreadStatus::Idle, ThreadAttention::None))
        };
        self.publish_thread_state(&event);
        None
    }

    /// Apply the screen reading that was due at `at`, unless it was dropped.
    fn settle_screen_state(&self, thread_id: &str, generation: ExecutionGeneration, at: Instant) {
        let event = {
            let mut guard = lock_unpoisoned(&self.state);
            let Some(session) = guard
                .sessions
                .get_mut(thread_id)
                .filter(|session| session.generation == generation)
            else {
                return;
            };
            let Some(term) = session.terminal.as_mut() else {
                return;
            };
            let Some((state, _)) = term.clock.pending.filter(|(_, due)| *due == at) else {
                return;
            };
            if hooks_decide(session, state.0) {
                return;
            }
            self.set_terminal_state(session, state)
        };
        self.publish_thread_state(&event);
    }

    fn set_terminal_state(
        &self,
        session: &mut LiveThreadSession,
        (status, attention): TerminalState,
    ) -> Value {
        if let Some(term) = session.terminal.as_mut() {
            // A newer report outranks a screen reading that is still waiting.
            term.clock.pending = None;
            term.clock.changed_at = Some(Instant::now());
        }
        session.status = status;
        session.attention = attention;
        let _ = self.sessions_registry.update_state(
            &session.thread_id,
            session.generation,
            status,
            attention,
            now_ms(),
        );
        session.thread_state_event(false)
    }
}

/// How long a screen reading waits for a contrary one. A CLI that redraws part
/// of its screen mid-turn must not end the turn.
fn screen_delay(
    current: ThreadStatus,
    changed_at: Option<Instant>,
    status: ThreadStatus,
    corroborated: bool,
) -> Duration {
    let millis = match status {
        // A CLI that just finished repaints its last busy row.
        ThreadStatus::Working
            if current == ThreadStatus::Idle
                && changed_at.is_some_and(|at| at.elapsed() < Duration::from_secs(2)) =>
        {
            800
        }
        ThreadStatus::Working => 150,
        ThreadStatus::Idle if corroborated => 300,
        ThreadStatus::Idle => 500,
        _ => 0,
    };
    Duration::from_millis(millis)
}

/// The session a status report may still change. A CLI that reports through
/// hooks is believed over what its terminal shows, apart from the readings its
/// provider still heeds, and one launched without a prompt is not working while
/// it starts.
fn reporting_session<'a>(
    sessions: &'a mut BTreeMap<String, LiveThreadSession>,
    thread_id: &str,
    generation: ExecutionGeneration,
    (status, _): TerminalState,
) -> Option<&'a mut LiveThreadSession> {
    let session = sessions.get_mut(thread_id)?;
    if session.generation != generation || hooks_decide(session, status) {
        return None;
    }
    let starting = session.status == ThreadStatus::Launching
        && status == ThreadStatus::Working
        && session
            .terminal
            .as_ref()
            .is_some_and(|term| !term.clock.prompted);
    if starting {
        return None;
    }
    session.terminal_interrupt.screen_read_at = Some(Instant::now());
    Some(session)
}

/// Show a state the CLI's own service announced. From the first one on it is
/// believed over the screen, as a hook report is.
pub(super) fn apply_reported_state(
    inner: &Arc<ThreadSessionInner>,
    thread_id: &str,
    generation: ExecutionGeneration,
    state: TerminalState,
) {
    let event = {
        let mut guard = lock_unpoisoned(&inner.state);
        let Some(session) = guard
            .sessions
            .get_mut(thread_id)
            .filter(|session| session.generation == generation)
        else {
            return;
        };
        session.has_cli_hook_plugin_activity = true;
        session.thread_status_source = "cli_hook";
        session.terminal_interrupt.settled_by_hook();
        session.error_message = None;
        if (session.status, session.attention) == state {
            return;
        }
        inner.set_terminal_state(session, state)
    };
    inner.publish_thread_state(&event);
}

/// Show a state the CLI announced.
pub(super) fn apply_terminal_state(
    inner: &Arc<ThreadSessionInner>,
    thread_id: &str,
    generation: ExecutionGeneration,
    state: TerminalState,
) {
    let event = {
        let mut guard = lock_unpoisoned(&inner.state);
        let Some(session) = reporting_session(&mut guard.sessions, thread_id, generation, state)
        else {
            return;
        };
        if (session.status, session.attention) == state {
            return;
        }
        inner.set_terminal_state(session, state)
    };
    inner.publish_thread_state(&event);
}

/// Show a state read from the screen, once nothing contradicts it.
pub(super) fn apply_screen_state(
    inner: &Arc<ThreadSessionInner>,
    thread_id: &str,
    generation: ExecutionGeneration,
    state: TerminalState,
    corroborated: bool,
) {
    let (delay, at) = {
        let mut guard = lock_unpoisoned(&inner.state);
        let Some(session) = reporting_session(&mut guard.sessions, thread_id, generation, state)
        else {
            return;
        };
        let current = (session.status, session.attention);
        let Some(term) = session.terminal.as_mut() else {
            return;
        };
        // The screen is not the turn's until the first prompt was typed into it.
        let unprompted = term.initial_submission.is_some() && state.0 != ThreadStatus::Idle;
        let clock = &mut term.clock;
        if state == current || unprompted {
            if clock
                .pending
                .is_some_and(|(pending, _)| pending.0 != state.0)
            {
                clock.pending = None;
            }
            return;
        }
        if clock.pending.is_some_and(|(pending, _)| {
            pending == state || (pending.0 != current.0 && state.0 == current.0)
        }) {
            return;
        }
        let delay = screen_delay(current.0, clock.changed_at, state.0, corroborated);
        if delay.is_zero() {
            let event = inner.set_terminal_state(session, state);
            drop(guard);
            inner.publish_thread_state(&event);
            return;
        }
        let at = Instant::now() + delay;
        clock.pending = Some((state, at));
        (delay, at)
    };
    let inner = Arc::downgrade(inner);
    let thread_id = thread_id.to_owned();
    std::thread::spawn(move || {
        std::thread::sleep(delay);
        if let Some(inner) = inner.upgrade() {
            inner.settle_screen_state(&thread_id, generation, at);
        }
    });
}

/// Apply a `terminal-osc` frame through the provider's reading of it.
pub(super) fn apply_terminal_osc(
    inner: &Arc<ThreadSessionInner>,
    thread_id: &str,
    generation: ExecutionGeneration,
    read: OscStatusFn,
    frame: &Value,
) {
    let events = frame["events"].as_array().map_or(&[][..], Vec::as_slice);
    let reports_program_status = {
        let mut guard = lock_unpoisoned(&inner.state);
        let Some(term) = guard
            .sessions
            .get_mut(thread_id)
            .filter(|session| session.generation == generation)
            .and_then(|session| session.terminal.as_mut())
        else {
            return;
        };
        term.clock.reports_program_status |=
            events.iter().any(|event| event["kind"] == "program-status");
        term.clock.reports_program_status
    };
    let state = events
        .iter()
        .rev()
        .filter(|event| !reports_program_status || event["kind"] != "title")
        .find_map(read);
    if let Some(state) = state {
        apply_terminal_state(inner, thread_id, generation, state);
    }
}

/// Keep the thread's config in step with what `chunk` of the screen says.
/// `catalog` holds the agent's capabilities once they were needed.
pub(super) fn apply_screen_config(
    inner: &Arc<ThreadSessionInner>,
    thread_id: &str,
    generation: ExecutionGeneration,
    read: ScreenConfigFn,
    chunk: &str,
    catalog: &OnceLock<Value>,
) {
    let current = lock_unpoisoned(&inner.state)
        .sessions
        .get(thread_id)
        .filter(|session| session.generation == generation)
        .map(|session| {
            (
                session.config.clone(),
                session.agent_kind.clone(),
                session.skill_location.clone(),
            )
        });
    let Some((config, agent_kind, location)) = current else {
        return;
    };
    if catalog.get().is_none()
        && let Some(found) = detected_capabilities(inner, &agent_kind, &location)
    {
        let _ = catalog.set(found);
    }
    let Some(next) = catalog
        .get()
        .and_then(|capabilities| read(&strip_ansi(chunk), capabilities, &config))
    else {
        return;
    };
    let event = {
        let mut guard = lock_unpoisoned(&inner.state);
        let Some(session) = guard
            .sessions
            .get_mut(thread_id)
            .filter(|session| session.generation == generation && session.config == config)
        else {
            return;
        };
        session.config = next;
        session.thread_state_event(false)
    };
    inner.publish_thread_state(&event);
}

pub(super) fn detected_capabilities(
    inner: &ThreadSessionInner,
    agent_kind: &str,
    location: &Value,
) -> Option<Value> {
    let cache = read_status_cache_at(&inner.base_dir)?;
    let statuses = json!({"windows": cache.windows, "wsl": cache.wsl});
    let status = crate::durable::agent_status(&statuses, location, agent_kind)?;
    Some(status["capabilities"].clone())
}

/// Type the response of a `terminal-auto-response` frame, once per terminal.
pub(super) fn answer_terminal_prompt(
    inner: &Arc<ThreadSessionInner>,
    thread_id: &str,
    generation: ExecutionGeneration,
    frame: &Value,
) {
    let Some(response) = frame["response"].as_str() else {
        return;
    };
    let answer = {
        let mut guard = lock_unpoisoned(&inner.state);
        guard
            .sessions
            .get_mut(thread_id)
            .filter(|session| session.generation == generation)
            .and_then(|session| session.terminal.as_mut())
            .filter(|term| !term.auto_answered)
            .and_then(|term| {
                term.auto_answered = true;
                Some((term.instance_id.clone(), term.input()?))
            })
    };
    if let Some((instance_id, input)) = answer {
        dispatch_terminal_input(
            inner,
            thread_id,
            generation,
            &instance_id,
            Some((input, response.to_owned())),
            |input, response| input.write_input(response.as_bytes()),
        );
    }
}
