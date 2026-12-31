//! What a launch that failed tells its caller and the thread's clients.

use super::*;

pub(super) const ALREADY_STARTING: &str = "Agent session is already starting.";
pub(super) const STOPPED_BEFORE_OPEN: &str = "Thread was stopped before its terminal opened.";
/// Something else took the thread over, or closed it, while it was opening.
pub(super) const SESSION_REPLACED: &str = "Session was replaced before startup completed.";
pub(super) const RETIREMENT_UNCONFIRMED: &str = "Previous thread execution retirement was not confirmed. Thread history is preserved; wait for the previous process to finish and retry, restart Poracode (or reboot if the prior executor crashed), or start a new thread.";

impl ThreadSessionService {
    /// A failed launch that leaves its thread without a runtime ends it in
    /// `error`. It is definite when nothing ran for it and no earlier session
    /// was given up to make room.
    pub(super) fn settle_failed_start(
        &self,
        payload: &Value,
        replacing: bool,
        error: ThreadCommandError,
    ) -> ThreadCommandError {
        let Some(thread_id) = payload["threadId"]
            .as_str()
            .filter(|id| !id.trim().is_empty())
        else {
            return error;
        };
        let (message, checked_first, retirement_unconfirmed) = match &error {
            ThreadCommandError::MissingSession(_) | ThreadCommandError::ReadUnavailable => {
                return error;
            }
            ThreadCommandError::LaunchFailed(message) => (message.clone(), true, false),
            ThreadCommandError::RetirementUnconfirmed(message) => (message.clone(), false, true),
            ThreadCommandError::Other(message) => (message.clone(), false, false),
        };
        // The thread is not failed: it is starting, stopped, taken over or gone.
        if [ALREADY_STARTING, STOPPED_BEFORE_OPEN, SESSION_REPLACED].contains(&message.as_str())
            || self.has_session(thread_id)
            || self.refuse_removed(thread_id, payload).is_err()
        {
            if message == STOPPED_BEFORE_OPEN
                && !self.has_session(thread_id)
                && self.refuse_removed(thread_id, payload).is_ok()
            {
                self.settle_orphaned_thread_inactive(thread_id);
            }
            return error;
        }
        self.publish_failed_start(thread_id, payload, &message);
        if retirement_unconfirmed {
            return error;
        }
        // Admission refusals are answered under their own codes.
        let definite = checked_first
            || (!replacing
                && payload["providerSwitch"].is_null()
                && !message.starts_with("host_resource_")
                && self.inner.backend.execd().thread_scopes_clear(thread_id));
        if definite {
            ThreadCommandError::LaunchFailed(message)
        } else {
            error
        }
    }

    /// No runtime will settle what clients already show, so the host does. A
    /// chat start that carried a message was a turn: the message is kept and
    /// the chat stays resumable.
    fn publish_failed_start(&self, thread_id: &str, payload: &Value, message: &str) {
        let gui = payload["presentationMode"] == "gui";
        let carried_prompt = starts_with_message(payload);
        // The thread shows the refusal without the code clients are answered by.
        let message = message
            .strip_prefix("host_resource_busy: ")
            .unwrap_or(message);
        // After a provider switch it would follow a divider that never came.
        if carried_prompt && payload["providerSwitch"].is_null() {
            self.inner.record_unsent_message(thread_id, payload);
        }
        let mut state = json!({
            "type": "thread-state",
            "threadId": thread_id,
            "status": "error",
            "attention": "error",
            "errorMessage": message,
            "canResumeWithConfig": carried_prompt
                || payload["sessionRef"].is_object()
                || payload["canResumeWithConfig"] == true,
            "forceCloseActiveTurn": true,
            "updatedAt": now_iso(),
        });
        if gui {
            self.inner.emit_runtime_event(
                thread_id,
                json!({"type": "error", "threadId": thread_id, "message": message}),
            );
            state["threadStatusSource"] = json!("server");
            state["sessionConfigOptions"] = Value::Null;
        }
        if carried_prompt {
            state["interruptedTurn"] = json!("error");
        }
        self.inner.publish_thread_state(&state);
    }

    /// Drop the record of a launch that did not open. False when the thread
    /// already belongs to something else.
    pub(super) fn cleanup_failed_start(
        &self,
        thread_id: &str,
        generation: ExecutionGeneration,
    ) -> bool {
        let removed = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let current = guard
                .sessions
                .get(thread_id)
                .is_some_and(|session| session.generation == generation);
            let removed = current.then(|| guard.sessions.remove(thread_id)).flatten();
            if let Some(sid) = removed
                .as_ref()
                .and_then(LiveThreadSession::provider_session_id)
            {
                guard.index_session_ref(thread_id, Some(sid), None);
            }
            removed.is_some()
        };
        self.inner.request_companion_stop(thread_id, generation);
        let _ = self.inner.sessions_registry.remove(thread_id, generation);
        removed
    }
}
