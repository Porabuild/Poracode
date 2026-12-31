//! Provider events on their way to clients and storage.

use super::*;

/// A turn is underway that the user has not asked to stop.
fn turn_is_running(session: &LiveThreadSession) -> bool {
    session.interrupting.is_none()
        && (session.active_turn_id.is_some()
            || matches!(
                session.status,
                ThreadStatus::Working | ThreadStatus::NeedsApproval | ThreadStatus::NeedsReply
            ))
}

/// Offers to resume the turn this state ends.
fn mark_cut_off(state_event: &mut Value) {
    state_event["interruptedTurn"] = json!("error");
}

pub(super) struct SessionProviderSink {
    pub(super) inner: Weak<ThreadSessionInner>,
    pub(super) thread_id: String,
    pub(super) generation: ExecutionGeneration,
}

impl SessionProviderSink {
    /// Publish the thread state when `change` altered this live session.
    fn publish_change(&self, change: impl FnOnce(&mut LiveThreadSession) -> bool) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let state_event = {
            let mut guard = lock_unpoisoned(&inner.state);
            let Some(session) = guard.sessions.get_mut(&self.thread_id) else {
                return;
            };
            if session.generation != self.generation
                || session.persistence_failed
                || !change(session)
            {
                return;
            }
            session.thread_state_event(false)
        };
        inner.publish_thread_state(&state_event);
    }
}

impl ProviderEventSink for SessionProviderSink {
    fn on_voice_event(&self, mut event: Value) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let Some(id) = event["connectionId"].as_str() else {
            return;
        };
        let _routing = lock_unpoisoned(&inner.runtime_routing);
        let mut guard = lock_unpoisoned(&inner.state);
        let Some(session) = guard.sessions.get_mut(&self.thread_id) else {
            return;
        };
        let Some(connection) = &session.voice_connection else {
            return;
        };
        if inner.disposed.load(Ordering::Acquire)
            || session.generation != self.generation
            || connection.provider_id != id
        {
            return;
        }
        event["connectionId"] = json!(connection.client_id);
        if matches!(event["type"].as_str(), Some("closed" | "error")) {
            session.voice_connection = None;
        }
        drop(guard);
        inner
            .events
            .publish(json!({ "type": "thread-voice", "threadId": self.thread_id, "event": event }));
    }

    fn take_message_boundary(&self) -> bool {
        self.inner.upgrade().is_some_and(|inner| {
            lock_unpoisoned(&inner.state)
                .message_boundaries
                .remove(&self.thread_id)
        })
    }

    fn on_runtime_event(&self, mut event: Value) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        if let Some(obj) = event.as_object_mut() {
            obj.entry("threadId".to_owned())
                .or_insert_with(|| json!(self.thread_id));
        }

        let routing = lock_unpoisoned(&inner.runtime_routing);
        if inner.disposed.load(Ordering::Acquire) {
            return;
        }
        let mut thread_state_event: Option<Value> = None;
        let mut queue_event = None;
        let mut confirmed_stop = false;
        let delivered;
        let decision = {
            let mut guard = lock_unpoisoned(&inner.state);
            let Some(session) = guard.sessions.get_mut(&self.thread_id) else {
                return;
            };
            if session.generation != self.generation || session.persistence_failed {
                return;
            }

            delivered = session.instructions_delivered_by(&event);
            inner.watch_lead_edits(session, &event);
            let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
            let mut failed = event_type == "error";
            match event_type {
                "turn.started" if session.active_turn_id.is_none() => {
                    if let Some(turn_id) = event.get("turnId").and_then(Value::as_str) {
                        session.active_turn_id = Some(turn_id.to_owned());
                        session.status = ThreadStatus::Working;
                        session.attention = ThreadAttention::Working;
                        session.error_message = None;
                        let _ = inner.sessions_registry.update_state(
                            &self.thread_id,
                            self.generation,
                            ThreadStatus::Working,
                            ThreadAttention::Working,
                            now_ms(),
                        );
                        thread_state_event = Some(session.thread_state_event(false));
                    }
                }
                "request.opened" => {
                    if let Ok(req_id) = extract_request_id(event.get("requestId")) {
                        let req_type = event
                            .get("requestType")
                            .and_then(Value::as_str)
                            .unwrap_or("tool_call_approval")
                            .to_owned();
                        let req_payload = event.get("payload").cloned().unwrap_or(Value::Null);
                        session.pending_requests.insert(
                            req_id.clone(),
                            PendingServerRequest {
                                request_id: req_id,
                                request_token: Uuid::new_v4().to_string(),
                                request_type: req_type,
                                payload: req_payload,
                                responding: false,
                            },
                        );
                        thread_state_event = inner.refresh_request_state(session);
                    }
                }
                "request.resolved" => {
                    if let Ok(req_id) = extract_request_id(event.get("requestId"))
                        && session.pending_requests.remove(&req_id).is_some()
                    {
                        thread_state_event = inner.refresh_request_state(session);
                    }
                }
                "turn.completed" => {
                    confirmed_stop = session.interrupting.take().is_some();
                    let turn_id = event.get("turnId").and_then(Value::as_str);
                    // Stop has already settled this turn, but clients still
                    // need its end: output that arrived since reopened it.
                    let stopped = turn_id.is_some()
                        && session.active_turn_id.is_none()
                        && session.stopped_turn_id.as_deref() == turn_id;
                    if !stopped
                        && turn_id.is_some_and(|id| session.active_turn_id.as_deref() != Some(id))
                    {
                        drop(guard);
                        if let Some(owed) = delivered {
                            inner.acknowledge_launch_instructions(&self.thread_id, &owed);
                        }
                        if confirmed_stop {
                            drop(routing);
                            inner.maybe_drain_pending_steer(&self.thread_id);
                        }
                        return;
                    }
                    session
                        .pending_requests
                        .retain(|id, _| super::delegated::is_delegated_request(id));
                    // A cancel that makes way for a staged steer is not a failure.
                    failed = match event["state"].as_str() {
                        Some("failed") => true,
                        Some("cancelled" | "interrupted") => session.pending_steer.is_none(),
                        _ => false,
                    };
                    if let Some(tid) = event.get("turnId").and_then(Value::as_str) {
                        session.last_completed_event_turn_id = Some(tid.to_owned());
                    }
                    session.active_turn_id = None;
                    if stopped {
                        session.stopped_turn_id = None;
                        thread_state_event = Some(session.thread_state_event(false));
                    }
                    let settles_later = event["state"] == "completed"
                        && session
                            .structured_handle
                            .as_ref()
                            .is_some_and(|handle| handle.reports_settled_status());
                    if !settles_later
                        && matches!(
                            session.status,
                            ThreadStatus::Working
                                | ThreadStatus::NeedsApproval
                                | ThreadStatus::NeedsReply
                        )
                    {
                        session.status = ThreadStatus::Idle;
                        session.attention = ThreadAttention::None;
                        let _ = inner.sessions_registry.update_state(
                            &self.thread_id,
                            self.generation,
                            ThreadStatus::Idle,
                            ThreadAttention::None,
                            now_ms(),
                        );
                        thread_state_event = Some(session.thread_state_event(false));
                    }
                    if !session.pending_requests.is_empty() {
                        thread_state_event = inner
                            .refresh_delegated_state(session)
                            .or(thread_state_event);
                    }
                    if event["state"] == "failed" && !confirmed_stop && !stopped {
                        mark_cut_off(
                            thread_state_event
                                .get_or_insert_with(|| session.thread_state_event(false)),
                        );
                    }
                }
                "item.started" => {
                    if let (Some(id), Some(kind)) =
                        (event["itemId"].as_str(), event["itemType"].as_str())
                    {
                        session.open_items.insert(id.to_owned(), kind.to_owned());
                    }
                }
                "item.completed" => {
                    if let Some(id) = event["itemId"].as_str() {
                        session.open_items.remove(id);
                    }
                }
                "error" => {
                    session.error_message = event["message"].as_str().map(str::to_owned);
                }
                "background_tasks.changed" => {
                    if let Some(tasks) = event.get("tasks").and_then(Value::as_array) {
                        session.background_tasks = tasks.clone();
                    }
                }
                _ => {}
            }

            if failed {
                queue_event = guard.pause_follow_ups(&self.thread_id);
            }
            guard
                .subagents
                .route_event(&self.thread_id, &mut event, now_ms())
        };

        if let Some(owed) = delivered {
            inner.acknowledge_launch_instructions(&self.thread_id, &owed);
        }
        match decision {
            SubagentRouteDecision::PublishBatches(batches) => {
                for (thread_id, events) in batches {
                    inner.emit_runtime_events_batch(&thread_id, events);
                }
            }
            SubagentRouteDecision::EmitDirect => inner.emit_runtime_event(&self.thread_id, event),
            SubagentRouteDecision::FlushPrefixThenEmit(mut prefix) => {
                prefix.push(event);
                inner.emit_runtime_events_batch(&self.thread_id, prefix);
            }
        }
        if let Some(ev) = thread_state_event {
            inner.publish_thread_state(&ev);
        }
        if let Some(ev) = queue_event {
            inner.events.publish(ev);
        }
        if confirmed_stop {
            drop(routing);
            inner.maybe_drain_pending_steer(&self.thread_id);
        }
    }

    fn on_session_ref(&self, session_ref: &str) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let state_event = {
            let mut guard = lock_unpoisoned(&inner.state);
            let (prev_sid, state_ev) = {
                let Some(session) = guard.sessions.get_mut(&self.thread_id) else {
                    return;
                };
                if session.generation != self.generation {
                    return;
                }
                if session.persistence_failed
                    || (session.can_resume_with_config
                        && session.provider_session_id() == Some(session_ref))
                {
                    return;
                }
                let prev = session.provider_session_id().map(str::to_owned);
                session.session_ref = Some(json!({
                    "providerSessionId": session_ref,
                    "discoveredAt": now_iso(),
                }));
                session.can_resume_with_config = true;
                (prev, session.thread_state_event(false))
            };
            guard.index_session_ref(&self.thread_id, prev_sid.as_deref(), Some(session_ref));
            state_ev
        };
        inner.publish_thread_state(&state_event);
    }

    fn on_session_config_options(&self, options: Value) {
        self.publish_change(|session| {
            if session.session_config_options.as_ref() == Some(&options) {
                return false;
            }
            session.session_config_options = Some(options);
            true
        });
    }

    fn on_slash_commands(&self, commands: Value) {
        self.publish_change(|session| {
            if session.slash_commands.as_ref() == Some(&commands) {
                return false;
            }
            session.slash_commands = Some(commands);
            true
        });
    }

    fn update_config(&self, change: &mut dyn FnMut(&mut serde_json::Map<String, Value>)) {
        self.publish_change(|session| {
            let Some(config) = session.config.as_object() else {
                return false;
            };
            let mut next = config.clone();
            change(&mut next);
            poracode_hostdb_writer::reader::strip_unrecognized_thread_mode(&mut next);
            if next == *config {
                return false;
            }
            session.config = Value::Object(next);
            session.cap_children();
            true
        });
    }

    fn on_status_change(&self, status: ThreadStatus, attention: ThreadAttention) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let state_event = {
            let mut guard = lock_unpoisoned(&inner.state);
            let Some(session) = guard.sessions.get_mut(&self.thread_id) else {
                return;
            };
            if session.generation != self.generation || session.persistence_failed {
                return;
            }
            if inner
                .sessions_registry
                .update_state(
                    &self.thread_id,
                    self.generation,
                    status,
                    attention,
                    now_ms(),
                )
                .is_err()
            {
                return;
            }
            let cut_off = status == ThreadStatus::Error && turn_is_running(session);
            session.status = status;
            session.attention = attention;
            if matches!(
                status,
                ThreadStatus::Idle | ThreadStatus::Finished | ThreadStatus::Error
            ) {
                session.interrupting = None;
            }
            if status != ThreadStatus::Error {
                session.error_message = None;
            }
            if matches!(status, ThreadStatus::Idle | ThreadStatus::Finished) {
                session.active_turn_id = None;
            }
            let mut event = session.thread_state_event(false);
            if cut_off {
                mark_cut_off(&mut event);
            }
            event
        };
        inner.publish_thread_state(&state_event);
        if status == ThreadStatus::Error {
            inner.pause_follow_ups(&self.thread_id);
        }
        if is_steer_drainable_status(status) {
            inner.maybe_drain_pending_steer(&self.thread_id);
        }
        if matches!(status, ThreadStatus::Idle | ThreadStatus::Finished) {
            inner.maybe_drain_follow_up_queue(&self.thread_id);
        }
    }

    fn on_turn_completed(&self, turn_id: &str, stop_reason: Option<&str>) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let delivered;
        let state_event = {
            let mut guard = lock_unpoisoned(&inner.state);
            let Some(session) = guard.sessions.get_mut(&self.thread_id) else {
                return;
            };
            if session.generation != self.generation || session.persistence_failed {
                return;
            }
            delivered = session.instructions_delivered_by_end(turn_id, stop_reason);
            let confirmed_stop = session.interrupting.take().is_some();
            if session.last_completed_event_turn_id.as_deref() == Some(turn_id) {
                session.last_completed_event_turn_id = None;
                None
            } else {
                if session.active_turn_id.as_deref() != Some(turn_id) {
                    drop(guard);
                    if let Some(owed) = delivered {
                        inner.acknowledge_launch_instructions(&self.thread_id, &owed);
                    }
                    if confirmed_stop {
                        inner.maybe_drain_pending_steer(&self.thread_id);
                    }
                    return;
                }
                session.active_turn_id = None;
                session
                    .pending_requests
                    .retain(|id, _| super::delegated::is_delegated_request(id));
                if matches!(
                    session.status,
                    ThreadStatus::Working | ThreadStatus::NeedsApproval | ThreadStatus::NeedsReply
                ) {
                    session.status = ThreadStatus::Idle;
                    session.attention = ThreadAttention::None;
                    let _ = inner.sessions_registry.update_state(
                        &self.thread_id,
                        self.generation,
                        ThreadStatus::Idle,
                        ThreadAttention::None,
                        now_ms(),
                    );
                    Some(session.thread_state_event(false))
                } else {
                    None
                }
            }
        };
        if let Some(owed) = delivered {
            inner.acknowledge_launch_instructions(&self.thread_id, &owed);
        }
        if let Some(ev) = state_event {
            inner.publish_thread_state(&ev);
        }
        inner.maybe_drain_pending_steer(&self.thread_id);
        inner.maybe_drain_follow_up_queue(&self.thread_id);
    }

    fn on_exit(&self, code: Option<i32>, message: Option<&str>) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let (state_event, retired) = {
            let mut guard = lock_unpoisoned(&inner.state);
            let Some(existing) = guard.sessions.get(&self.thread_id) else {
                return;
            };
            if existing.generation != self.generation {
                return;
            }
            let Some(mut session) = guard.sessions.remove(&self.thread_id) else {
                return;
            };
            if let Some(sid) = session.provider_session_id().map(str::to_owned) {
                guard.index_session_ref(&self.thread_id, Some(&sid), None);
            }
            let cut_off = turn_is_running(&session);
            session.active_turn_id = None;
            let retired = session.structured_handle.take();
            let failed = code.is_some_and(|c| c != 0) || message.is_some();
            if session.persistence_failed {
                session.status = ThreadStatus::Error;
                session.attention = ThreadAttention::Error;
            } else if failed {
                session.status = ThreadStatus::Error;
                session.attention = ThreadAttention::Error;
                session.error_message = message
                    .map(str::to_owned)
                    .or_else(|| code.map(|c| format!("Session exited with code {c}")));
            } else {
                session.status = ThreadStatus::Inactive;
                session.attention = ThreadAttention::None;
            }
            let mut event = session.thread_state_event(true);
            if cut_off {
                mark_cut_off(&mut event);
            }
            (event, retired)
        };
        let _ = inner
            .sessions_registry
            .remove(&self.thread_id, self.generation);
        inner.publish_thread_state(&state_event);
        inner.pause_follow_ups(&self.thread_id);
        drop(retired);
        inner.events.publish(json!({
            "type": "thread-exited",
            "threadId": self.thread_id,
            "exitCode": code,
        }));
    }
}
