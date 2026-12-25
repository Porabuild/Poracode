//! Questions Poracode itself asks in a thread. They wait there like the
//! agent's own, but the answer comes back to the host.

use std::sync::mpsc::{RecvTimeoutError, Sender, channel};
use std::time::Instant;

use super::*;
use crate::native_supervisor::providers::child_access::{self, Access};

const PREFIX: &str = "poracode:";
/// How often a waiting question looks whether its turn is still running.
const CHECK_EVERY: Duration = Duration::from_millis(250);

pub(super) type WaitingRequests = Mutex<HashMap<String, Sender<bool>>>;

/// How the user answered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Decision {
    Allowed,
    Denied,
    /// The turn ended, or nobody answered in time.
    Unanswered,
}

pub(super) fn is_host_request(request_id: &str) -> bool {
    request_id.starts_with(PREFIX)
}

impl ThreadSessionService {
    /// Whether the thread's agent already does everything without asking.
    /// `None` when the thread has no chat to ask in.
    pub(crate) fn has_full_access(&self, thread_id: &str) -> Option<bool> {
        let guard = lock_unpoisoned(&self.inner.state);
        let session = guard.sessions.get(thread_id)?;
        session.structured_handle.as_ref()?;
        Some(child_access::access(&session.provider_id, &session.config) == Access::Full)
    }

    /// Asks the user to allow something and waits for the answer.
    pub(crate) fn ask_user(
        &self,
        thread_id: &str,
        summary: &str,
        details: Value,
        wait: Duration,
    ) -> Decision {
        let id = format!("{PREFIX}{}", Uuid::new_v4());
        let (sender, answers) = channel();
        lock_unpoisoned(&self.inner.host_requests).insert(id.clone(), sender);
        self.emit_delegated(
            thread_id,
            json!({
                "type": "request.opened",
                "threadId": thread_id,
                "requestId": id,
                "requestType": "tool_call_approval",
                "payload": {
                    "summary": summary,
                    "details": details,
                    "options": [
                        { "optionId": "allow", "label": "Allow" },
                        { "optionId": "deny", "label": "Deny" },
                    ],
                },
            }),
        );
        let deadline = Instant::now() + wait;
        let decision = loop {
            match answers.recv_timeout(CHECK_EVERY) {
                Ok(true) => break Decision::Allowed,
                Ok(false) => break Decision::Denied,
                Err(RecvTimeoutError::Disconnected) => break Decision::Unanswered,
                Err(RecvTimeoutError::Timeout) => {
                    if Instant::now() >= deadline || !self.is_waiting(thread_id, &id) {
                        break Decision::Unanswered;
                    }
                }
            }
        };
        lock_unpoisoned(&self.inner.host_requests).remove(&id);
        self.emit_delegated(
            thread_id,
            json!({
                "type": "request.resolved",
                "threadId": thread_id,
                "requestId": id,
                "outcome": match decision {
                    Decision::Allowed => "accepted",
                    Decision::Denied => "declined",
                    Decision::Unanswered => "cancelled",
                },
            }),
        );
        decision
    }

    fn is_waiting(&self, thread_id: &str, request_id: &str) -> bool {
        !self.inner.disposed.load(Ordering::Acquire)
            && lock_unpoisoned(&self.inner.state)
                .sessions
                .get(thread_id)
                .is_some_and(|session| session.pending_requests.contains_key(request_id))
    }

    pub(super) fn answer_host_request(
        &self,
        request_id: &str,
        response: &Value,
    ) -> Result<(), String> {
        let chosen = response["optionId"]
            .as_str()
            .or_else(|| response["optionIds"][0].as_str());
        let allowed = match chosen {
            Some("allow") => true,
            Some("deny") => false,
            _ => return Err("Choose allow or deny.".to_owned()),
        };
        lock_unpoisoned(&self.inner.host_requests)
            .get(request_id)
            .and_then(|waiting| waiting.send(allowed).ok())
            .ok_or_else(|| "This request is no longer pending.".to_owned())
    }

    /// A line in the chat about something Poracode did.
    pub(crate) fn show_notice(&self, thread_id: &str, message: &str) {
        self.inner.emit_runtime_event(
            thread_id,
            json!({
                "type": "warning",
                "presentation": "notice",
                "threadId": thread_id,
                "message": message,
            }),
        );
    }
}
