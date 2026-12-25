//! What happens when a provider does not confirm that it stopped.

use super::*;

/// How long a provider has to confirm an interrupt. Output it keeps streaming
/// does not extend this.
const INTERRUPT_DEADLINE: Duration = Duration::from_secs(3);

/// An interrupt the provider has not confirmed yet.
pub(super) struct PendingInterrupt {
    id: Uuid,
    turn_id: Option<String>,
}

impl PendingInterrupt {
    pub(super) fn new(turn_id: Option<String>) -> Self {
        Self {
            id: Uuid::new_v4(),
            turn_id,
        }
    }
}

impl ThreadSessionInner {
    /// Closes the session if the interrupt recorded on it is still unconfirmed
    /// at the deadline. The next message resumes the conversation.
    pub(super) fn watch_interrupt(self: &Arc<Self>, thread_id: &str) {
        let (generation, id, deadline) = {
            let guard = lock_unpoisoned(&self.state);
            let Some(session) = guard.sessions.get(thread_id) else {
                return;
            };
            let Some(pending) = &session.interrupting else {
                return;
            };
            let deadline = guard.interrupt_deadline.unwrap_or(INTERRUPT_DEADLINE);
            (session.generation, pending.id, deadline)
        };
        let inner = Arc::downgrade(self);
        let thread_id = thread_id.to_owned();
        std::thread::spawn(move || {
            std::thread::sleep(deadline);
            if let Some(inner) = inner.upgrade() {
                inner.force_stop_unconfirmed(&thread_id, generation, id);
            }
        });
    }

    /// Interrupts the running turn so a staged message can replace it.
    pub(super) fn interrupt_for_steer(
        self: &Arc<Self>,
        thread_id: &str,
        handle: &Arc<dyn ProviderSessionHandle>,
        turn_id: Option<&str>,
    ) {
        if let Some(session) = lock_unpoisoned(&self.state).sessions.get_mut(thread_id)
            && session.interrupting.is_none()
            && session.active_turn_id.as_deref() == turn_id
        {
            session.interrupting = Some(PendingInterrupt::new(turn_id.map(str::to_owned)));
        }
        self.watch_interrupt(thread_id);
        if let Err(error) = handle.interrupt(turn_id) {
            eprintln!("could not interrupt the turn for a steer: {error}");
            self.forget_interrupt(thread_id);
        }
    }

    pub(super) fn forget_interrupt(&self, thread_id: &str) {
        if let Some(session) = lock_unpoisoned(&self.state).sessions.get_mut(thread_id) {
            session.interrupting = None;
        }
    }

    fn force_stop_unconfirmed(
        self: &Arc<Self>,
        thread_id: &str,
        generation: ExecutionGeneration,
        id: Uuid,
    ) {
        let unconfirmed = lock_unpoisoned(&self.state)
            .sessions
            .get(thread_id)
            .is_some_and(|session| {
                session.generation == generation
                    && session
                        .interrupting
                        .as_ref()
                        .is_some_and(|pending| pending.id == id)
            });
        if unconfirmed {
            self.close_stopped_session(thread_id, generation);
        }
    }

    /// Lets the agents of the selected sessions finish their open rows while
    /// the sessions still accept events. Call it without any lock held.
    pub(super) fn settle_open_rows(&self, selects: impl Fn(&str, ExecutionGeneration) -> bool) {
        let handles: Vec<_> = lock_unpoisoned(&self.state)
            .sessions
            .iter()
            .filter(|(id, session)| selects(id, session.generation))
            .filter_map(|(_, session)| session.structured_handle.clone())
            .collect();
        for handle in handles {
            handle.settle_open_rows();
        }
    }

    /// Ends the provider session after a Stop. The thread stays resumable and
    /// a message that was waiting on the stopped turn goes to the queue.
    pub(super) fn close_stopped_session(
        self: &Arc<Self>,
        thread_id: &str,
        generation: ExecutionGeneration,
    ) {
        // A late Stop must not touch the session that replaced its own.
        self.settle_open_rows(|id, current| id == thread_id && current == generation);
        let (turn_id, open_items, had_tasks, pending, handle, state_event) = {
            let mut guard = lock_unpoisoned(&self.state);
            if guard
                .sessions
                .get(thread_id)
                .is_none_or(|session| session.generation != generation)
            {
                return;
            }
            let Some(mut session) = guard.sessions.remove(thread_id) else {
                return;
            };
            if let Some(sid) = session.provider_session_id().map(str::to_owned) {
                guard.index_session_ref(thread_id, Some(&sid), None);
            }
            let pending = session.pending_steer.take();
            if pending.is_some() {
                guard
                    .follow_up_queues
                    .entry(thread_id.to_owned())
                    .or_default();
            }
            let turn_id = session
                .interrupting
                .take()
                .and_then(|pending| pending.turn_id)
                .or_else(|| session.active_turn_id.take());
            let had_tasks = !std::mem::take(&mut session.background_tasks).is_empty();
            let handle = session.structured_handle.take();
            session.active_turn_id = None;
            session.pending_requests.clear();
            session.status = ThreadStatus::Inactive;
            session.attention = ThreadAttention::None;
            (
                turn_id,
                std::mem::take(&mut session.open_items),
                had_tasks,
                pending,
                handle,
                session.thread_state_event(true),
            )
        };
        for event in open_item_endings(thread_id, open_items) {
            self.emit_runtime_event(thread_id, event);
        }
        if let Some(turn_id) = turn_id {
            self.emit_runtime_event(
                thread_id,
                json!({"type": "turn.completed", "threadId": thread_id, "turnId": turn_id, "state": "interrupted"}),
            );
        }
        if had_tasks {
            self.emit_runtime_event(
                thread_id,
                json!({"type": "background_tasks.changed", "threadId": thread_id, "tasks": []}),
            );
        }
        let _ = self.sessions_registry.remove(thread_id, generation);
        self.publish_thread_state(&state_event);
        if let Some(slot) = pending {
            self.events.publish(json!({
                "type": "thread-pending-steer",
                "threadId": thread_id,
                "pending": Value::Null,
            }));
            self.requeue_follow_up(thread_id, slot.into_queued());
        }
        let inner = Arc::clone(self);
        let thread = thread_id.to_owned();
        // Reaches the thread although its session is already gone.
        let unconfirmed = Box::new(move |message: String| {
            inner.emit_runtime_event(
                &thread,
                json!({"type": "error", "threadId": thread, "message": message}),
            );
        });
        if let Some(handle) = handle
            && let Err(error) = handle.close_stopped(unconfirmed)
        {
            eprintln!("could not close the stopped agent: {error}");
        }
    }
}

/// What finishes the rows a closed session can no longer finish itself.
pub(super) fn open_item_endings(thread_id: &str, items: BTreeMap<String, String>) -> Vec<Value> {
    items
        .into_iter()
        .map(|(item_id, kind)| {
            let mut event =
                json!({"type": "item.completed", "threadId": thread_id, "itemId": item_id});
            // Text stays as far as it got; an operation that was cut off failed.
            if !matches!(kind.as_str(), "assistant_message" | "reasoning" | "plan") {
                event["payload"] = json!({ "status": "error" });
            }
            event
        })
        .collect()
}
