//! Turning what the PTY owner reports about a running CLI into thread status.

use super::super::providers::{OscStatusFn, TerminalState};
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
}

impl TerminalClock {
    pub(super) fn note_screen_state(&mut self, (status, _): TerminalState) {
        self.screen_busy |= status != ThreadStatus::Idle;
    }
}

/// Start over the silence allowed after a chunk of output.
pub(super) fn note_terminal_output(
    inner: &Arc<ThreadSessionInner>,
    session: &mut LiveThreadSession,
    silence: Option<Duration>,
) {
    let working = session.status == ThreadStatus::Working && !session.has_cli_hook_plugin_activity;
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
            let still_reports = !session.has_cli_hook_plugin_activity
                && interrupt
                    .screen_read_at
                    .is_some_and(|at| at.elapsed() < INTERRUPT_GRACE / 2);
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
            if session.status != ThreadStatus::Working || session.has_cli_hook_plugin_activity {
                return None;
            }
            self.set_terminal_state(session, (ThreadStatus::Idle, ThreadAttention::None))
        };
        self.publish_thread_state(&event);
        None
    }

    fn set_terminal_state(
        &self,
        session: &mut LiveThreadSession,
        (status, attention): TerminalState,
    ) -> Value {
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

/// Show `state` for the thread. A CLI that reports through hooks is believed
/// over anything read from its screen.
pub(super) fn apply_terminal_state(
    inner: &Arc<ThreadSessionInner>,
    thread_id: &str,
    generation: ExecutionGeneration,
    state: TerminalState,
) {
    let event = {
        let mut guard = lock_unpoisoned(&inner.state);
        let Some(session) = guard.sessions.get_mut(thread_id) else {
            return;
        };
        if session.generation != generation || session.has_cli_hook_plugin_activity {
            return;
        }
        session.terminal_interrupt.screen_read_at = Some(Instant::now());
        if (session.status, session.attention) == state {
            return;
        }
        inner.set_terminal_state(session, state)
    };
    inner.publish_thread_state(&event);
}

/// Apply a `terminal-osc` frame through the provider's reading of it.
pub(super) fn apply_terminal_osc(
    inner: &Arc<ThreadSessionInner>,
    thread_id: &str,
    generation: ExecutionGeneration,
    read: OscStatusFn,
    frame: &Value,
) {
    let events = frame["events"].as_array().map(Vec::as_slice);
    if let Some(state) = events.unwrap_or_default().iter().rev().find_map(read) {
        apply_terminal_state(inner, thread_id, generation, state);
    }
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
