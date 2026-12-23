//! Reopening a session the agent dropped while it kept running, so the prompt
//! that found out can be sent again.

use super::*;

/// What reopening needs, kept by the session worker.
pub(super) struct Recovery {
    pub(super) init: InitializeResponse,
    pub(super) cwd: String,
    pub(super) servers: Vec<McpServer>,
    pub(super) sign_in_check: Option<acp_errors::SignInCheck>,
    pub(super) session_id: String,
    pub(super) gate: Arc<Mutex<AcpDispatch>>,
    /// The reopened session's modes and options, for the retry to take.
    pub(super) reopened: Option<SessionOpenOutcome>,
    /// The prompt to run again, ahead of anything queued.
    pub(super) again: Option<WorkerCommand>,
    /// The turn whose prompt is being sent a second time.
    pub(super) retried: Option<String>,
}

pub(super) enum Dropped {
    /// The failure was something else.
    No,
    /// The session is open again and the prompt runs once more.
    Reopened,
    /// It cannot be brought back, so the session ends.
    Lost,
}

/// The prompt that failed.
pub(super) struct Attempt<'a> {
    pub(super) turn_id: &'a str,
    pub(super) prompt: &'a str,
    pub(super) segments: Option<&'a Value>,
    pub(super) config: Option<&'a Value>,
}

impl Recovery {
    pub(super) fn is_retry(&self, turn_id: &str) -> bool {
        self.retried.as_deref() == Some(turn_id)
    }

    /// Call when a step of `attempt` failed. `repeatable` is false once the
    /// agent acted on the prompt or the user stopped it.
    pub(super) fn after_failure<R: Read, W: Write>(
        &mut self,
        attempt: Attempt<'_>,
        repeatable: bool,
        backend: &mut AcpBackend<R, W>,
        handler: &mut dyn AcpClientHandler,
    ) -> Dropped {
        if !backend.take_dropped_session() {
            return Dropped::No;
        }
        let capabilities = &self.init.agent_capabilities;
        let reopens =
            capabilities.load_session || capabilities.session_capabilities.supports_resume();
        if !reopens || !repeatable || self.is_retry(attempt.turn_id) {
            return Dropped::Lost;
        }
        // Queued again first, so a Stop during the reload reaches the retry.
        {
            let mut gate = lock_unpoisoned(&self.gate);
            gate.running = None;
            gate.queued.insert(attempt.turn_id.to_owned());
        }
        let opened = backend.open_or_resume_session(
            &self.init,
            &self.cwd,
            &self.servers,
            Some(&self.session_id),
            self.sign_in_check,
            handler,
        );
        match opened {
            Ok(opened) => {
                self.retried = Some(attempt.turn_id.to_owned());
                self.again = Some(WorkerCommand::Prompt {
                    turn_id: attempt.turn_id.to_owned(),
                    prompt: attempt.prompt.to_owned(),
                    segments: attempt.segments.cloned(),
                    settings: None,
                    turn_config: attempt.config.cloned().map(Box::new),
                    claude_mcp: None,
                });
                self.reopened = Some(opened);
                Dropped::Reopened
            }
            Err(error) => {
                eprintln!("[acp] could not reopen a dropped session: {error}");
                Dropped::Lost
            }
        }
    }
}
