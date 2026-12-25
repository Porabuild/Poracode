//! Queued follow-ups and pending steers.

use super::*;

// ---------------------------------------------------------------------------
// Follow-up queue, pending steer, requests, controlled execution, subagents
// ---------------------------------------------------------------------------

impl PendingSteerSlot {
    pub(super) fn into_queued(self) -> QueuedFollowUpItem {
        QueuedFollowUpItem {
            id: format!("follow-up-{}", Uuid::new_v4()),
            prompt: self.prompt,
            segments: self.segments,
            config: self.config,
            client_context: self.client_context,
            staged_at: self.staged_at,
            user_message_item_id: self.user_message_item_id,
        }
    }
}

#[derive(Clone, Debug)]
pub(super) struct QueuedFollowUpItem {
    pub(super) id: String,
    pub(super) prompt: String,
    pub(super) segments: Option<Value>,
    pub(super) config: Value,
    pub(super) client_context: Option<Value>,
    pub(super) staged_at: u64,
    pub(super) user_message_item_id: String,
}

impl QueuedFollowUpItem {
    pub(super) fn to_wire(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("id".to_owned(), json!(self.id));
        obj.insert("prompt".to_owned(), json!(self.prompt));
        obj.insert("stagedAt".to_owned(), json!(self.staged_at));
        if let Some(segments) = &self.segments {
            obj.insert("segments".to_owned(), segments.clone());
        }
        Value::Object(obj)
    }
}

#[derive(Clone, Debug, Default)]
pub(super) struct ThreadFollowUpQueue {
    pub(super) items: VecDeque<QueuedFollowUpItem>,
    pub(super) paused: bool,
}

impl ThreadFollowUpQueue {
    pub(super) fn to_wire(&self) -> Value {
        if self.items.is_empty() {
            return Value::Null;
        }
        let items: Vec<Value> = self.items.iter().map(QueuedFollowUpItem::to_wire).collect();
        json!({
            "items": items,
            "paused": self.paused,
        })
    }
}

#[derive(Clone, Debug)]
pub(super) struct PendingSteerSlot {
    pub(super) id: String,
    pub(super) prompt: String,
    pub(super) segments: Option<Value>,
    pub(super) config: Value,
    pub(super) client_context: Option<Value>,
    pub(super) staged_at: u64,
    pub(super) user_message_item_id: String,
}

impl PendingSteerSlot {
    pub(super) fn to_wire(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("id".to_owned(), json!(self.id));
        obj.insert("prompt".to_owned(), json!(self.prompt));
        obj.insert("stagedAt".to_owned(), json!(self.staged_at));
        if let Some(segments) = &self.segments {
            obj.insert("segments".to_owned(), segments.clone());
        }
        Value::Object(obj)
    }
}

impl ThreadSessionService {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn stage_pending_steer_slot(
        &self,
        thread_id: &str,
        generation: ExecutionGeneration,
        prompt: String,
        segments: Option<Value>,
        config: Value,
        client_context: Option<Value>,
        user_message_item_id: String,
    ) -> Result<(), String> {
        let slot = PendingSteerSlot {
            id: format!("steer-{}", Uuid::new_v4()),
            prompt,
            segments,
            config,
            client_context,
            staged_at: now_ms(),
            user_message_item_id,
        };
        let wire = slot.to_wire();
        {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get_mut(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            if session.generation != generation {
                return Err("Session generation changed before steer was staged.".to_owned());
            }
            session.pending_steer = Some(slot);
        }
        self.inner.events.publish(json!({
            "type": "thread-pending-steer",
            "threadId": thread_id,
            "pending": wire,
        }));
        Ok(())
    }

    pub(super) fn set_pending_steer(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let prompt = payload
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| "prompt must be a string".to_owned())?;
        let segments = payload.get("segments").filter(|v| v.is_array()).cloned();
        validate_sendable_input(prompt, segments.as_ref())?;
        let mut config = payload
            .get("config")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or_else(|| "config must be an object".to_owned())?;

        let client_context = payload.get("clientContext").filter(|v| v.is_object());

        let (generation, status, active_turn_id, has_existing_steer, interrupting, handle) = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get_mut(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            if !session.presentation_mode.is_gui() {
                return Err("Pending steer is only supported for GUI threads.".to_owned());
            }
            session.require_mention_tools(segments.as_ref())?;
            config = crew_mcp::with_crew_tools(config, session.leads_crews);
            session.update_config(&config);
            let handle = session
                .structured_handle
                .clone()
                .ok_or_else(|| format!("Thread {thread_id} has no live structured session."))?;
            (
                session.generation,
                session.send_status(),
                session.active_turn_id.clone(),
                session.pending_steer.is_some(),
                session.interrupting.is_some(),
                handle,
            )
        };

        let segments = self.inner.skill_segments(thread_id, segments);
        let formatted = if handle.lane() == RuntimeLane::CodexJsonRpc {
            prompt.to_owned()
        } else {
            format_prompt_from_segments(segments.as_ref(), prompt)
        };
        let user_item_id = self.inner.expect_message(thread_id, payload);

        if status == ThreadStatus::Working
            && !has_existing_steer
            && self
                .inner
                .try_codex_command(
                    thread_id,
                    generation,
                    &handle,
                    &formatted,
                    segments.as_ref(),
                    Some(&user_item_id),
                    &config,
                    true,
                )
                .is_some()
        {
            return Ok(());
        }

        if status == ThreadStatus::Working
            && !has_existing_steer
            && let Some(turn_id) = active_turn_id.as_deref()
            && self.inner.try_native_steer(
                thread_id,
                &handle,
                turn_id,
                &formatted,
                segments.as_ref(),
                &config,
                self.inner.turn_client_context(
                    thread_id,
                    &handle,
                    turn_id,
                    &formatted,
                    client_context,
                ),
                &user_item_id,
            )
        {
            return Ok(());
        }

        // After a Stop the provider may still be ending the last turn.
        if is_steer_drainable_status(status) && !has_existing_steer && !interrupting {
            let turn_id = Uuid::new_v4().to_string();
            return self.dispatch_structured_turn(
                thread_id,
                generation,
                &turn_id,
                &formatted,
                segments.as_ref(),
                &config,
                client_context,
                Some(&user_item_id),
                false,
                false,
            );
        }

        self.stage_pending_steer_slot(
            thread_id,
            generation,
            formatted,
            segments,
            config,
            client_context.cloned(),
            user_item_id,
        )?;

        if status == ThreadStatus::Working {
            self.inner
                .interrupt_for_steer(thread_id, &handle, active_turn_id.as_deref());
        } else if is_steer_drainable_status(status) {
            self.inner.maybe_drain_pending_steer(thread_id);
        }
        Ok(())
    }

    pub(super) fn clear_pending_steer(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let cleared = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let session = guard
                .sessions
                .get_mut(thread_id)
                .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
            session.pending_steer.take().is_some()
        };
        if cleared {
            self.inner.events.publish(json!({
                "type": "thread-pending-steer",
                "threadId": thread_id,
                "pending": Value::Null,
            }));
        }
        Ok(())
    }

    pub(super) fn queue_thread_follow_up(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        let prompt = payload
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| "prompt must be a string".to_owned())?;
        let segments = payload.get("segments").filter(|v| v.is_array()).cloned();
        validate_sendable_input(prompt, segments.as_ref())?;
        let mut config = payload
            .get("config")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or_else(|| "config must be an object".to_owned())?;
        let client_context = payload.get("clientContext").cloned();

        let queue_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let status = {
                let session = guard
                    .sessions
                    .get(thread_id)
                    .ok_or_else(|| format!("Unknown thread session: {thread_id}"))?;
                if session.presentation_mode != PresentationMode::Gui {
                    return Err("Follow-up queue is only supported for GUI threads.".to_owned());
                }
                session.require_mention_tools(segments.as_ref())?;
                config = crew_mcp::with_crew_tools(config, session.leads_crews);
                session.status
            };
            let queue = guard
                .follow_up_queues
                .entry(thread_id.to_owned())
                .or_default();
            let next_staged_at = queue
                .items
                .back()
                .map_or_else(now_ms, |last| now_ms().max(last.staged_at));
            queue.items.push_back(QueuedFollowUpItem {
                id: format!("follow-up-{}", Uuid::new_v4()),
                prompt: prompt.to_owned(),
                segments,
                config,
                client_context,
                staged_at: next_staged_at,
                user_message_item_id: format!("user-{}", Uuid::new_v4()),
            });
            if matches!(status, ThreadStatus::Error | ThreadStatus::Inactive) {
                queue.paused = true;
            }
            json!({
                "type": "thread-follow-up-queue",
                "threadId": thread_id,
                "queue": queue.to_wire(),
            })
        };
        self.inner.events.publish(queue_event);
        self.inner.maybe_drain_follow_up_queue(thread_id);
        Ok(())
    }

    pub(super) fn remove_queued_thread_follow_up(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let id = req_str(payload, "id")?;
        let queue_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let queue = guard
                .follow_up_queues
                .get_mut(thread_id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            let pos = queue
                .items
                .iter()
                .position(|item| item.id == id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            queue.items.remove(pos);
            let wire = queue.to_wire();
            if queue.items.is_empty() {
                guard.follow_up_queues.remove(thread_id);
            }
            json!({
                "type": "thread-follow-up-queue",
                "threadId": thread_id,
                "queue": wire,
            })
        };
        self.inner.events.publish(queue_event);
        Ok(())
    }

    pub(super) fn reorder_queued_thread_follow_up(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let id = req_str(payload, "id")?;
        let before_id = match payload.get("beforeId") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if !s.is_empty() => Some(s.as_str()),
            _ => return Err("beforeId must be a non-empty string or null".to_owned()),
        };

        let queue_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let queue = guard
                .follow_up_queues
                .get_mut(thread_id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            let src_idx = queue
                .items
                .iter()
                .position(|item| item.id == id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            if let Some(target_id) = before_id {
                if !queue.items.iter().any(|item| item.id == target_id) {
                    return Err(format!("Follow-up item {target_id} not found."));
                }
                if target_id == id {
                    return Ok(());
                }
            }
            let Some(entry) = queue.items.remove(src_idx) else {
                return Err(format!("Follow-up item {id} not found."));
            };
            if let Some(target_id) = before_id {
                let dst_idx = queue
                    .items
                    .iter()
                    .position(|item| item.id == target_id)
                    .unwrap_or(queue.items.len());
                queue.items.insert(dst_idx, entry);
            } else {
                queue.items.push_back(entry);
            }
            json!({
                "type": "thread-follow-up-queue",
                "threadId": thread_id,
                "queue": queue.to_wire(),
            })
        };
        self.inner.events.publish(queue_event);
        self.inner.maybe_drain_follow_up_queue(thread_id);
        Ok(())
    }

    pub(super) fn edit_queued_thread_follow_up(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let id = req_str(payload, "id")?;
        let prompt = payload
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| "prompt must be a string".to_owned())?;
        let segments = payload.get("segments").filter(|v| v.is_array()).cloned();
        validate_sendable_input(prompt, segments.as_ref())?;
        let expected_staged_at = payload.get("expectedStagedAt").and_then(Value::as_u64);

        let queue_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            if let Some(session) = guard.sessions.get(thread_id) {
                session.require_mention_tools(segments.as_ref())?;
            }
            let queue = guard
                .follow_up_queues
                .get_mut(thread_id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            let paused = queue.paused;
            let item = queue
                .items
                .iter_mut()
                .find(|entry| entry.id == id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            if let Some(expected) = expected_staged_at
                && (expected != item.staged_at || !paused)
            {
                return Err("Follow-up item changed before edit could be saved.".to_owned());
            }
            item.prompt = prompt.to_owned();
            item.segments = segments;
            item.staged_at = now_ms().max(item.staged_at.saturating_add(1));
            json!({
                "type": "thread-follow-up-queue",
                "threadId": thread_id,
                "queue": queue.to_wire(),
            })
        };
        self.inner.events.publish(queue_event);
        self.inner.maybe_drain_follow_up_queue(thread_id);
        Ok(())
    }

    pub(super) fn steer_queued_thread_follow_up(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let id = req_str(payload, "id")?;
        self.assert_unowned(thread_id)?;

        let item = {
            let guard = lock_unpoisoned(&self.inner.state);
            let queue = guard
                .follow_up_queues
                .get(thread_id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            queue
                .items
                .iter()
                .find(|entry| entry.id == id)
                .cloned()
                .ok_or_else(|| format!("Follow-up item {id} not found."))?
        };
        self.reopen_retired_session(thread_id)?;

        let mut steer_payload = Map::new();
        steer_payload.insert("threadId".to_owned(), json!(thread_id));
        steer_payload.insert("prompt".to_owned(), json!(item.prompt));
        steer_payload.insert("config".to_owned(), item.config.clone());
        steer_payload.insert(
            "userMessageItemId".to_owned(),
            json!(item.user_message_item_id),
        );
        if let Some(segments) = item.segments {
            steer_payload.insert("segments".to_owned(), segments);
        }
        if let Some(ctx) = item.client_context {
            steer_payload.insert("clientContext".to_owned(), ctx);
        }
        self.set_pending_steer(&Value::Object(steer_payload))?;

        let queue_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            if let Some(queue) = guard.follow_up_queues.get_mut(thread_id) {
                if let Some(pos) = queue.items.iter().position(|entry| entry.id == id) {
                    queue.items.remove(pos);
                }
                let wire = queue.to_wire();
                if queue.items.is_empty() {
                    guard.follow_up_queues.remove(thread_id);
                }
                Some(json!({
                    "type": "thread-follow-up-queue",
                    "threadId": thread_id,
                    "queue": wire,
                }))
            } else {
                None
            }
        };
        if let Some(ev) = queue_event {
            self.inner.events.publish(ev);
        }
        Ok(())
    }

    pub(super) fn pause_thread_follow_ups(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        let id = req_str(payload, "id")?;
        let queue_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let queue = guard
                .follow_up_queues
                .get_mut(thread_id)
                .ok_or_else(|| format!("Follow-up item {id} not found."))?;
            if !queue.items.iter().any(|item| item.id == id) {
                return Err(format!("Follow-up item {id} not found."));
            }
            queue.paused = true;
            json!({
                "type": "thread-follow-up-queue",
                "threadId": thread_id,
                "queue": queue.to_wire(),
            })
        };
        self.inner.events.publish(queue_event);
        Ok(())
    }

    pub(super) fn resume_thread_follow_ups(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.assert_unowned(thread_id)?;
        if !lock_unpoisoned(&self.inner.state)
            .follow_up_queues
            .contains_key(thread_id)
        {
            return Ok(());
        }
        self.reopen_retired_session(thread_id)?;
        let queue_event = {
            let mut guard = lock_unpoisoned(&self.inner.state);
            let Some(queue) = guard.follow_up_queues.get_mut(thread_id) else {
                return Ok(());
            };
            queue.paused = false;
            json!({
                "type": "thread-follow-up-queue",
                "threadId": thread_id,
                "queue": queue.to_wire(),
            })
        };
        self.inner.events.publish(queue_event);
        self.inner.maybe_drain_follow_up_queue(thread_id);
        Ok(())
    }

    /// A Stop can end the provider session while messages still wait.
    fn reopen_retired_session(&self, thread_id: &str) -> Result<(), String> {
        let live = lock_unpoisoned(&self.inner.state)
            .sessions
            .contains_key(thread_id);
        if !live {
            self.ensure_thread_running(&json!({ "threadId": thread_id }))
                .map_err(ThreadCommandError::into_message)?;
        }
        Ok(())
    }

    pub(super) fn get_thread_follow_up_queue(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        let guard = lock_unpoisoned(&self.inner.state);
        Ok(guard
            .follow_up_queues
            .get(thread_id)
            .map_or(Value::Null, ThreadFollowUpQueue::to_wire))
    }
}

impl ThreadSessionInner {
    pub(super) fn maybe_drain_pending_steer(self: &Arc<Self>, thread_id: &str) {
        let candidate = {
            let mut guard = lock_unpoisoned(&self.state);
            let Some(session) = guard.sessions.get_mut(thread_id) else {
                return;
            };
            if session.presentation_mode != PresentationMode::Gui
                || !is_steer_drainable_status(session.status)
                || session.interrupting.is_some()
            {
                return;
            }
            let Some(slot) = session.pending_steer.take() else {
                return;
            };
            let Some(handle) = session.structured_handle.clone() else {
                session.pending_steer = Some(slot);
                return;
            };
            let turn_id = Uuid::new_v4().to_string();
            let generation = session.generation;
            session.update_config(&slot.config);
            if handle.lane() != RuntimeLane::CodexJsonRpc
                || codex_slash_command(&slot.prompt).is_none()
            {
                session.active_turn_id = Some(turn_id.clone());
                session.status = ThreadStatus::Working;
                session.attention = ThreadAttention::Working;
                session.error_message = None;
                let _ = self.sessions_registry.update_state(
                    thread_id,
                    generation,
                    ThreadStatus::Working,
                    ThreadAttention::Working,
                    now_ms(),
                );
            }
            let state_event = session.thread_state_event(false);
            (slot, handle, turn_id, generation, state_event)
        };

        let (slot, handle, turn_id, generation, state_event) = candidate;
        self.events.publish(json!({
            "type": "thread-pending-steer",
            "threadId": thread_id,
            "pending": Value::Null,
        }));

        if handle.lane() == RuntimeLane::CodexJsonRpc && codex_slash_command(&slot.prompt).is_some()
        {
            let inner = Arc::clone(self);
            let thread_id = thread_id.to_owned();
            std::thread::spawn(move || {
                let wait = inner.try_codex_command(
                    &thread_id,
                    generation,
                    &handle,
                    &slot.prompt,
                    slot.segments.as_ref(),
                    Some(&slot.user_message_item_id),
                    &slot.config,
                    false,
                );
                if wait == Some(false)
                    && lock_unpoisoned(&inner.state)
                        .sessions
                        .get(&thread_id)
                        .is_some_and(|session| session.generation == generation)
                {
                    inner.maybe_drain_pending_steer(&thread_id);
                    inner.maybe_drain_follow_up_queue(&thread_id);
                }
            });
            return;
        }

        self.emit_user_message(
            thread_id,
            &slot.user_message_item_id,
            &slot.prompt,
            slot.segments.as_ref(),
            slot.config.get("model").and_then(Value::as_str),
            false,
        );
        self.publish_thread_state(&state_event);

        let client_context = self.turn_client_context(
            thread_id,
            &handle,
            &turn_id,
            &slot.prompt,
            slot.client_context.as_ref(),
        );
        let input = turn_prep::prepare(&slot.prompt, slot.segments.as_ref(), client_context);
        if let Err(err) = self.start_structured_turn(
            &handle,
            thread_id,
            &turn_id,
            &input.prompt,
            &slot.config,
            input.segments.as_ref(),
        ) {
            self.requeue_follow_up(thread_id, slot.into_queued());
            self.mark_turn_dispatch_failed(thread_id, generation, &turn_id, &err);
        }
    }

    pub(super) fn maybe_drain_follow_up_queue(self: &Arc<Self>, thread_id: &str) {
        let candidate = {
            let mut guard = lock_unpoisoned(&self.state);
            let can_drain = guard.sessions.get(thread_id).is_some_and(|s| {
                s.presentation_mode == PresentationMode::Gui
                    && matches!(
                        s.status,
                        ThreadStatus::Idle | ThreadStatus::Finished | ThreadStatus::Error
                    )
                    && s.pending_steer.is_none()
                    && s.active_turn_id.is_none()
                    && s.interrupting.is_none()
                    && s.structured_handle.is_some()
            });
            if !can_drain {
                return;
            }
            let queue_item_and_event = {
                let Some(queue) = guard.follow_up_queues.get_mut(thread_id) else {
                    return;
                };
                if queue.paused {
                    return;
                }
                let Some(item) = queue.items.pop_front() else {
                    return;
                };
                let wire = queue.to_wire();
                (
                    item,
                    json!({
                        "type": "thread-follow-up-queue",
                        "threadId": thread_id,
                        "queue": wire,
                    }),
                )
            };

            let (item, queue_event) = queue_item_and_event;
            let Some(session) = guard.sessions.get_mut(thread_id) else {
                return;
            };
            let Some(handle) = session.structured_handle.clone() else {
                return;
            };
            let turn_id = Uuid::new_v4().to_string();
            let generation = session.generation;
            session.update_config(&item.config);
            if handle.lane() != RuntimeLane::CodexJsonRpc
                || codex_slash_command(&item.prompt).is_none()
            {
                session.active_turn_id = Some(turn_id.clone());
                session.status = ThreadStatus::Working;
                session.attention = ThreadAttention::Working;
                session.error_message = None;
                let _ = self.sessions_registry.update_state(
                    thread_id,
                    generation,
                    ThreadStatus::Working,
                    ThreadAttention::Working,
                    now_ms(),
                );
            }
            let state_event = session.thread_state_event(false);
            (item, queue_event, handle, turn_id, generation, state_event)
        };

        let (mut item, queue_event, handle, turn_id, generation, state_event) = candidate;
        self.events.publish(queue_event);
        item.segments = self.skill_segments(thread_id, item.segments);

        let formatted = if handle.lane() == RuntimeLane::CodexJsonRpc {
            item.prompt.clone()
        } else {
            format_prompt_from_segments(item.segments.as_ref(), &item.prompt)
        };
        if handle.lane() == RuntimeLane::CodexJsonRpc && codex_slash_command(&formatted).is_some() {
            self.drop_empty_follow_up_queue(thread_id);
            let inner = Arc::clone(self);
            let thread_id = thread_id.to_owned();
            std::thread::spawn(move || {
                let wait = inner.try_codex_command(
                    &thread_id,
                    generation,
                    &handle,
                    &formatted,
                    item.segments.as_ref(),
                    Some(&item.user_message_item_id),
                    &item.config,
                    false,
                );
                if wait == Some(false)
                    && lock_unpoisoned(&inner.state)
                        .sessions
                        .get(&thread_id)
                        .is_some_and(|session| session.generation == generation)
                {
                    inner.maybe_drain_pending_steer(&thread_id);
                    inner.maybe_drain_follow_up_queue(&thread_id);
                }
            });
            return;
        }
        self.emit_user_message(
            thread_id,
            &item.user_message_item_id,
            &formatted,
            item.segments.as_ref(),
            item.config.get("model").and_then(Value::as_str),
            false,
        );
        self.publish_thread_state(&state_event);

        let client_context = self.turn_client_context(
            thread_id,
            &handle,
            &turn_id,
            &formatted,
            item.client_context.as_ref(),
        );
        let input = turn_prep::prepare(&formatted, item.segments.as_ref(), client_context);
        if let Err(err) = self.start_structured_turn(
            &handle,
            thread_id,
            &turn_id,
            &input.prompt,
            &item.config,
            input.segments.as_ref(),
        ) {
            self.requeue_follow_up(thread_id, item);
            self.mark_turn_dispatch_failed(thread_id, generation, &turn_id, &err);
        } else {
            self.drop_empty_follow_up_queue(thread_id);
        }
    }

    fn drop_empty_follow_up_queue(&self, thread_id: &str) {
        let mut guard = lock_unpoisoned(&self.state);
        if guard
            .follow_up_queues
            .get(thread_id)
            .is_some_and(|queue| queue.items.is_empty())
        {
            guard.follow_up_queues.remove(thread_id);
        }
    }

    /// Returns a message that never reached the provider to the head of the
    /// queue and holds it there. A closed thread gets nothing back.
    pub(super) fn requeue_follow_up(&self, thread_id: &str, item: QueuedFollowUpItem) {
        let event = {
            let mut guard = lock_unpoisoned(&self.state);
            if !guard.sessions.contains_key(thread_id)
                && !guard.follow_up_queues.contains_key(thread_id)
            {
                return;
            }
            let queue = guard
                .follow_up_queues
                .entry(thread_id.to_owned())
                .or_default();
            queue.items.push_front(item);
            queue.paused = true;
            json!({
                "type": "thread-follow-up-queue",
                "threadId": thread_id,
                "queue": queue.to_wire(),
            })
        };
        self.events.publish(event);
    }

    pub(super) fn pause_follow_ups(&self, thread_id: &str) {
        let event = lock_unpoisoned(&self.state).pause_follow_ups(thread_id);
        if let Some(event) = event {
            self.events.publish(event);
        }
    }

    pub(super) fn mark_turn_dispatch_failed(
        &self,
        thread_id: &str,
        generation: ExecutionGeneration,
        turn_id: &str,
        err: &str,
    ) {
        let state_event = {
            let mut guard = lock_unpoisoned(&self.state);
            if let Some(session) = guard.sessions.get_mut(thread_id)
                && session.generation == generation
            {
                if session.active_turn_id.as_deref() == Some(turn_id) {
                    session.active_turn_id = None;
                }
                session.status = ThreadStatus::Error;
                session.attention = ThreadAttention::Error;
                session.error_message = Some(err.to_owned());
                let _ = self.sessions_registry.update_state(
                    thread_id,
                    generation,
                    ThreadStatus::Error,
                    ThreadAttention::Error,
                    now_ms(),
                );
                Some(session.thread_state_event(false))
            } else {
                None
            }
        };
        if let Some(ev) = state_event {
            self.publish_thread_state(&ev);
        }
        self.pause_follow_ups(thread_id);
    }
}

impl SessionsState {
    /// Holds the thread's queue after a Stop or a failure. Returns the event to
    /// publish when that changed anything.
    pub(super) fn pause_follow_ups(&mut self, thread_id: &str) -> Option<Value> {
        let queue = self.follow_up_queues.get_mut(thread_id)?;
        if queue.paused {
            return None;
        }
        queue.paused = true;
        Some(json!({
            "type": "thread-follow-up-queue",
            "threadId": thread_id,
            "queue": queue.to_wire(),
        }))
    }
}

pub(super) fn is_steer_drainable_status(status: ThreadStatus) -> bool {
    matches!(
        status,
        ThreadStatus::Idle | ThreadStatus::NeedsReply | ThreadStatus::Error
    )
}
