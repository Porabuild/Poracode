//! A delegated child's events and requests in its parent thread.

use super::*;

/// The run, and the child's own request id, of a request a child opened.
fn delegated_request(request_id: &str) -> Option<(&str, &str)> {
    request_id
        .split_once("::")
        .filter(|(run, _)| Uuid::parse_str(run).is_ok())
}

pub(super) fn is_delegated_request(request_id: &str) -> bool {
    delegated_request(request_id).is_some()
}

impl ThreadSessionService {
    /// Record a child's event in its parent thread. Its requests wait there
    /// for the user like the thread's own.
    pub(crate) fn emit_delegated(&self, thread_id: &str, event: Value) {
        let _routing = lock_unpoisoned(&self.inner.runtime_routing);
        if self.inner.disposed.load(Ordering::Acquire) {
            return;
        }
        let state_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            guard.sessions.get_mut(thread_id).and_then(|session| {
                let id = extract_request_id(event.get("requestId")).ok()?;
                match event["type"].as_str() {
                    Some("request.opened") => {
                        session.pending_requests.insert(
                            id.clone(),
                            PendingServerRequest {
                                request_id: id,
                                request_token: Uuid::new_v4().to_string(),
                                request_type: event["requestType"]
                                    .as_str()
                                    .unwrap_or("tool_call_approval")
                                    .to_owned(),
                                payload: event["payload"].clone(),
                                responding: false,
                            },
                        );
                    }
                    Some("request.resolved") => {
                        session.pending_requests.remove(&id)?;
                    }
                    _ => return None,
                }
                self.inner.refresh_delegated_state(session)
            })
        };
        self.inner.emit_runtime_event(thread_id, event);
        if let Some(state_event) = state_event {
            self.inner.publish_thread_state(&state_event);
        }
    }

    /// Answer a request of the thread's own agent, or of the child that
    /// opened it.
    pub(super) fn answer_request(
        &self,
        thread_id: &str,
        handle: &Arc<dyn ProviderSessionHandle>,
        request_id: &str,
        response: Value,
    ) -> Result<(), String> {
        if super::host_requests::is_host_request(request_id) {
            return self.answer_host_request(request_id, &response);
        }
        let Some((run, request)) = delegated_request(request_id) else {
            return handle.respond_server_request(request_id, response);
        };
        let runs = lock_unpoisoned(&self.inner.state)
            .sessions
            .get(thread_id)
            .and_then(|session| session.crossagent_access.as_ref())
            .and_then(CrossagentSessionAccess::runs);
        runs.ok_or_else(|| "This request is no longer pending.".to_owned())?
            .respond(thread_id, run, request, response)
    }
}

impl ThreadSessionInner {
    /// A child can ask while its parent has no turn running.
    pub(super) fn refresh_delegated_state(&self, session: &mut LiveThreadSession) -> Option<Value> {
        if session.active_turn_id.is_some() {
            return self.refresh_request_state(session);
        }
        if session.persistence_failed
            || !matches!(
                session.status,
                ThreadStatus::Idle | ThreadStatus::NeedsReply | ThreadStatus::NeedsApproval
            )
        {
            return None;
        }
        let (status, attention) = if session
            .pending_requests
            .values()
            .any(|request| request.request_type != "tool_user_input")
        {
            (ThreadStatus::NeedsApproval, ThreadAttention::NeedsApproval)
        } else if !session.pending_requests.is_empty() {
            (ThreadStatus::NeedsReply, ThreadAttention::NeedsReply)
        } else {
            (ThreadStatus::Idle, ThreadAttention::None)
        };
        if (session.status, session.attention) == (status, attention) {
            return None;
        }
        self.sessions_registry
            .update_state(
                &session.thread_id,
                session.generation,
                status,
                attention,
                now_ms(),
            )
            .ok()?;
        session.status = status;
        session.attention = attention;
        Some(session.thread_state_event(false))
    }
}
