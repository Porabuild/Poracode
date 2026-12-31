//! Stopping sessions.

use super::*;

fn is_orphaned_live_status(status: &str) -> bool {
    matches!(
        status,
        "launching" | "working" | "idle" | "needs_approval" | "needs_reply"
    )
}

impl ThreadSessionService {
    // -----------------------------------------------------------------------
    // Close & Subagent Subscriptions
    // -----------------------------------------------------------------------

    pub(crate) fn close_worktree_sessions(&self, path: &str) -> Result<(), String> {
        let (state, wait) = self
            .inner
            .agent_started
            .wait_timeout_while(
                lock_unpoisoned(&self.inner.state),
                std::time::Duration::from_secs(10),
                |s| {
                    s.pending_starts
                        .values()
                        .any(|cwd| super::super::git_workspace::worktree_contains(path, cwd))
                },
            )
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if wait.timed_out() {
            return Err(format!("Agent still starting in {path}."));
        }
        let ids: Vec<_> = state
            .sessions
            .iter()
            .filter(|(_, session)| {
                super::super::git_workspace::worktree_contains(path, &session.cwd)
                    || session.agent_wsl.as_ref().is_some_and(|wsl| {
                        let share = super::super::wsl::location_unc_path(&wsl.distro, &wsl.cwd);
                        super::super::git_workspace::worktree_contains(path, &share)
                    })
            })
            .map(|(id, _)| id.clone())
            .collect();
        drop(state);
        let mut result = Ok(());
        for id in ids {
            if !matches!(self.retire_thread_runtime(&id), Ok(true)) {
                result = Err(format!("Could not confirm agent {id} stopped in {path}."));
            }
        }
        result
    }

    /// A removed install must not keep running under its threads.
    pub(crate) fn close_agent_sessions(&self, agent_kind: &str) {
        let ids: Vec<_> = lock_unpoisoned(&self.inner.state)
            .sessions
            .iter()
            .filter(|(_, session)| session.agent_kind == agent_kind)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            if !matches!(self.retire_thread_runtime(&id), Ok(true)) {
                eprintln!("[hostd] could not confirm {agent_kind} stopped in thread {id}.");
            }
        }
    }

    /// A launch that has not opened its terminal yet has nothing to retire, so
    /// it has to stop itself.
    fn stop_pending_start(&self, thread_id: &str) {
        let mut state = lock_unpoisoned(&self.inner.state);
        // An exit racing explicit close must not schedule a new conversation.
        if let Some(term) = state
            .sessions
            .get_mut(thread_id)
            .and_then(|s| s.terminal.as_mut())
        {
            term.resume = None;
        }
        if state.pending_starts.contains_key(thread_id)
            || state.rejected_resumes.contains_key(thread_id)
        {
            state.stopped_starts.insert(thread_id.to_owned());
            self.inner.agent_started.notify_all();
        }
    }

    pub(super) fn close_thread(&self, payload: &Value) -> Result<(), String> {
        let thread_id = req_str(payload, "threadId")?;
        self.stop_pending_start(thread_id);
        let _ = self.retire_thread_runtime(thread_id)?;
        self.inner.crew_edits.forget(thread_id);
        Ok(())
    }

    pub(super) fn close_thread_confirmed(&self, payload: &Value) -> Result<Value, String> {
        let thread_id = req_str(payload, "threadId")?;
        if payload["waitForStart"] == true {
            let (_state, wait) = self
                .inner
                .agent_started
                .wait_timeout_while(
                    lock_unpoisoned(&self.inner.state),
                    std::time::Duration::from_secs(10),
                    |state| state.pending_starts.contains_key(thread_id),
                )
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if wait.timed_out() {
                return Ok(json!({ "confirmed": false }));
            }
        }
        self.stop_pending_start(thread_id);
        let confirmed = self.retire_thread_runtime(thread_id)? && {
            let state = lock_unpoisoned(&self.inner.state);
            !state.pending_starts.contains_key(thread_id) && !state.sessions.contains_key(thread_id)
        };
        Ok(json!({ "confirmed": confirmed }))
    }

    /// Retires the runtime ahead of a new one for the same thread. Messages
    /// waiting in its queue stay, paused when they were meant for another
    /// provider.
    pub(super) fn retire_for_replacement(
        &self,
        thread_id: &str,
        provider_switch: bool,
    ) -> Result<bool, String> {
        let waiting = lock_unpoisoned(&self.inner.state)
            .follow_up_queues
            .remove(thread_id);
        let retired = self.retire_thread_runtime(thread_id);
        if let Some(queue) = waiting {
            let paused = {
                let mut state = lock_unpoisoned(&self.inner.state);
                state.follow_up_queues.insert(thread_id.to_owned(), queue);
                provider_switch
                    .then(|| state.pause_follow_ups(thread_id))
                    .flatten()
            };
            if let Some(event) = paused {
                self.inner.events.publish(event);
            }
        }
        retired
    }

    /// When no live runtime exists for `thread_id`, settle any orphaned live
    /// status persisted in SQLite (`launching`/`working`/`idle`/etc.) back to
    /// `inactive` without clobbering `error`/`inactive`/`finished` rows or an
    /// active non-stopped launch.
    pub(super) fn settle_orphaned_thread_inactive(&self, thread_id: &str) {
        let Ok(row) = self
            .inner
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
        else {
            return;
        };
        let Some(status) = row.get("status").and_then(Value::as_str) else {
            return;
        };
        if !is_orphaned_live_status(status) {
            return;
        }
        let sequence = {
            let state = lock_unpoisoned(&self.inner.state);
            let active_runtime = state.sessions.contains_key(thread_id)
                || (state.pending_starts.contains_key(thread_id)
                    && !state.stopped_starts.contains(thread_id));
            if active_runtime {
                return;
            }
            state_order::next()
        };
        self.inner.publish_thread_state(&json!({
            "type": "thread-state",
            "threadId": thread_id,
            "status": "inactive",
            "attention": "none",
            "forceCloseActiveTurn": true,
            "updatedAt": now_iso(),
            state_order::SEQUENCE: sequence,
        }));
    }

    pub(super) fn retire_thread_runtime(&self, thread_id: &str) -> Result<bool, String> {
        // A lost executor cannot confirm anything, and a launch starts here.
        // Retirement still runs when this fails.
        let reconnected = self.inner.backend.execd().recover_lost_connection();
        self.inner.events.publish(json!({
            "type": "cross-host-thread-grants-retired",
            "threadId": thread_id,
        }));

        // Before any scope check below, which counts its process.
        let companion = lock_unpoisoned(&self.inner.state)
            .companions
            .remove(thread_id);
        if let Some((_, companion)) = companion {
            companion.stop();
        }

        self.inner.settle_open_rows(|id, _| id == thread_id);
        let routing = lock_unpoisoned(&self.inner.runtime_routing);
        let mut batches = lock_unpoisoned(&self.inner.state)
            .subagents
            .drain_buffers(Some(thread_id));
        let removed = 'remove: {
            let mut guard = lock_unpoisoned(&self.inner.state);
            guard.follow_up_queues.remove(thread_id);
            guard.subagents.clear_thread(thread_id);
            let Some(mut session) = guard.sessions.remove(thread_id) else {
                break 'remove None;
            };
            if let Some(sid) = session.provider_session_id().map(str::to_owned) {
                guard.index_session_ref(thread_id, Some(&sid), None);
            }
            session.status = ThreadStatus::Inactive;
            session.attention = ThreadAttention::None;
            session.active_turn_id = None;
            session.last_completed_event_turn_id = None;
            session.pending_steer = None;
            let state_event = session.thread_state_event(true);
            let structured = session.structured_handle.take();
            let pty = session.terminal.take().and_then(|mut t| {
                t.exited = true;
                t.handle.take()
            });
            let endings =
                stop::open_item_endings(thread_id, std::mem::take(&mut session.open_items));
            match batches.iter_mut().find(|(id, _)| id == thread_id) {
                Some((_, events)) => events.extend(endings),
                None if !endings.is_empty() => batches.push((thread_id.to_owned(), endings)),
                None => {}
            }
            Some((session.generation, state_event, structured, pty))
        };
        for (thread_id, events) in batches {
            self.inner.emit_runtime_events_batch(&thread_id, events);
        }
        drop(routing);

        let Some((generation, state_event, structured, pty)) = removed else {
            let mut clear = self.inner.backend.execd().thread_scopes_clear(thread_id);
            if !clear && reconnected.is_ok() {
                clear = self
                    .inner
                    .backend
                    .execd()
                    .reconcile_thread_scopes(thread_id, Duration::from_secs(6));
            }
            return if clear {
                self.settle_orphaned_thread_inactive(thread_id);
                Ok(true)
            } else {
                reconnected.map(|()| false)
            };
        };

        let _ = self.inner.sessions_registry.remove(thread_id, generation);
        self.inner.publish_thread_state(&state_event);

        let mut confirmed = true;
        if let Some(handle) = structured
            && handle.close().is_err()
        {
            confirmed = false;
        }
        if let Some(handle) = pty {
            match handle.close() {
                Ok(c) => {
                    if !c {
                        confirmed = false;
                    }
                }
                Err(_) => confirmed = false,
            }
            let _ = self.inner.scrollback.handle_event(
                crate::scrollback::ScrollbackEvent::ThreadExited {
                    thread_id: thread_id.to_owned(),
                },
            );
        }

        let _ = &self.inner.base_dir;
        let clear = if confirmed {
            let mut clear = self.inner.backend.execd().thread_scopes_clear(thread_id);
            if !clear && reconnected.is_ok() {
                clear = self
                    .inner
                    .backend
                    .execd()
                    .reconcile_thread_scopes(thread_id, Duration::from_secs(6));
            }
            clear
        } else {
            false
        };
        if clear {
            Ok(true)
        } else {
            reconnected.map(|()| false)
        }
    }
}
