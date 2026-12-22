//! Turning what the PTY owner reports about a running CLI into thread status.

use super::super::providers::{OscStatusFn, TerminalState};
use super::*;

/// Show `state` for the thread. A CLI that reports through hooks is believed
/// over anything read from its screen.
pub(super) fn apply_terminal_state(
    inner: &Arc<ThreadSessionInner>,
    thread_id: &str,
    generation: ExecutionGeneration,
    (status, attention): TerminalState,
) {
    let event = {
        let mut guard = lock_unpoisoned(&inner.state);
        let Some(session) = guard.sessions.get_mut(thread_id) else {
            return;
        };
        if session.generation != generation
            || session.has_cli_hook_plugin_activity
            || (session.status, session.attention) == (status, attention)
        {
            return;
        }
        session.status = status;
        session.attention = attention;
        let _ = inner.sessions_registry.update_state(
            thread_id,
            generation,
            status,
            attention,
            now_ms(),
        );
        session.thread_state_event(false)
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
