//! Learning which conversation a terminal CLI started, and replacing a launch
//! whose saved conversation the CLI no longer has.

use std::collections::HashSet;
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel};
use std::time::{Duration, Instant, SystemTime};

use super::super::providers::{SessionScope, SessionStore, TerminalProvider};
use super::*;

/// How long output has to settle before the store is read, growing while the
/// CLI keeps running without having stored a session.
const FIRST_SETTLE: Duration = Duration::from_secs(1);
const LONGEST_SETTLE: Duration = Duration::from_secs(8);
/// A resume the CLI rejects says so and exits; a conversation that ran has
/// printed more than this.
const REJECTED_RESUME_OUTPUT_LIMIT: usize = 16_384;

/// Kept while a terminal resumes a conversation, to start a new one instead.
pub(super) struct ResumeAttempt {
    pub(super) provider: &'static TerminalProvider,
    pub(super) payload: Value,
}

impl ResumeAttempt {
    /// The launch to run instead, when `term` shows its CLI rejected the id.
    pub(super) fn replacement(self, term: &TerminalRuntimeState) -> Option<Value> {
        if term.scrollback.output_length > REJECTED_RESUME_OUTPUT_LIMIT {
            return None;
        }
        let output =
            super::super::detection::capabilities::strip_ansi(&term.scrollback.materialize());
        if !self.provider.rejected_resume(&output) {
            return None;
        }
        let mut payload = self.payload;
        payload.as_object_mut()?.remove("sessionRef");
        payload["initialSize"] = json!({ "cols": term.cols, "rows": term.rows });
        Some(payload)
    }
}

impl ThreadSessionService {
    /// Run `launch` on its own thread: the caller is the executor's reader,
    /// which a launch waits on. `failed` reports the original exit instead.
    pub(super) fn relaunch_terminal(
        inner: Arc<ThreadSessionInner>,
        thread_id: String,
        generation: ExecutionGeneration,
        launch: Value,
        failed: impl FnOnce(&ThreadSessionInner) + Send + 'static,
    ) {
        std::thread::spawn(move || {
            let (mut state, wait) = inner
                .agent_started
                .wait_timeout_while(
                    lock_unpoisoned(&inner.state),
                    Duration::from_secs(10),
                    |s| {
                        let pending = !inner.disposed.load(Ordering::Acquire)
                            && s.rejected_resumes.get(&thread_id) == Some(&generation)
                            && s.pending_starts.contains_key(&thread_id)
                            && !s.stopped_starts.contains(&thread_id)
                            && !s.sessions.contains_key(&thread_id);
                        #[cfg(test)]
                        if pending && let Some(waiter) = s.relaunch_waiter.take() {
                            let _ = waiter.send(());
                        }
                        pending
                    },
                )
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.rejected_resumes.get(&thread_id) != Some(&generation) {
                return;
            }
            if inner.disposed.load(Ordering::Acquire) || state.sessions.contains_key(&thread_id) {
                state.rejected_resumes.remove(&thread_id);
                return;
            }
            if state.stopped_starts.remove(&thread_id) || wait.timed_out() {
                state.rejected_resumes.remove(&thread_id);
                drop(state);
                failed(&inner);
                return;
            }
            drop(state);
            let service = ThreadSessionService {
                inner: Arc::clone(&inner),
                owns_sessions: false,
            };
            // Check the generation again under the admission lock. A manual
            // launch or close can win while the payload is being validated.
            let result = service.start_if_current(&launch, false, Some(generation));
            let mut state = lock_unpoisoned(&inner.state);
            if state.rejected_resumes.get(&thread_id) != Some(&generation) {
                return;
            }
            state.rejected_resumes.remove(&thread_id);
            state.stopped_starts.remove(&thread_id);
            if inner.disposed.load(Ordering::Acquire) || state.sessions.contains_key(&thread_id) {
                return;
            }
            drop(state);
            if let Err(error) = result {
                eprintln!(
                    "Could not start a new conversation for {thread_id}: {}",
                    error.into_message()
                );
                failed(&inner);
            }
        });
    }
}

/// Watch the CLI's session store for the conversation this launch creates.
/// Each signal on the returned channel says the terminal printed something;
/// closing it ends the watch after one last look.
pub(super) fn watch_for_session_id(
    inner: &Arc<ThreadSessionInner>,
    thread_id: String,
    agent_kind: String,
    generation: ExecutionGeneration,
    store: &'static SessionStore,
    scope: SessionScope,
) -> Option<SyncSender<()>> {
    if scope.wsl && scope.distro.is_none() {
        eprintln!("Cannot identify the session of {thread_id}: its distribution is unreachable");
        return None;
    }
    // Filesystem timestamps are coarser than the clock. A distribution's clock
    // can drift from the host's, so there only the listing tells old from new.
    let since = if scope.wsl {
        SystemTime::UNIX_EPOCH
    } else {
        SystemTime::now() - Duration::from_secs(2)
    };
    // Without knowing what already exists, an old conversation could be taken.
    let known: HashSet<String> = match (store.list)(&scope) {
        Ok(stored) => stored.into_iter().map(|session| session.key).collect(),
        Err(error) => {
            eprintln!("Cannot identify the session of {thread_id}: {error}");
            return None;
        }
    };
    let (activity, output) = sync_channel(1);
    let inner = Arc::downgrade(inner);
    let watch = move || {
        let mut settle_for = FIRST_SETTLE;
        let mut reported = false;
        loop {
            let open = output.recv().is_ok() && settle(&output, settle_for);
            let Some(inner) = inner.upgrade() else {
                return;
            };
            let mut created = (store.list)(&scope).unwrap_or_else(|error| {
                if !std::mem::replace(&mut reported, true) {
                    eprintln!("Cannot identify the session of {thread_id}: {error}");
                }
                Vec::new()
            });
            created.retain(|session| session.modified >= since && !known.contains(&session.key));
            created.sort_by_key(|session| std::cmp::Reverse(session.modified));
            let bound = created
                .iter()
                .filter_map(|session| (store.claim)(&scope, session))
                .filter(|id| super::super::providers::is_session_id(id))
                .any(|id| bind_session_id(&inner, &thread_id, &agent_kind, generation, &id));
            if bound || !open {
                return;
            }
            settle_for = (settle_for * 2).min(LONGEST_SETTLE);
        }
    };
    match std::thread::Builder::new()
        .name("terminal-session-ref".into())
        .spawn(watch)
    {
        Ok(_) => Some(activity),
        Err(error) => {
            eprintln!("Cannot watch for the terminal session id: {error}");
            None
        }
    }
}

/// Wait out a burst of output. False once the channel has closed.
fn settle(output: &Receiver<()>, quiet_after: Duration) -> bool {
    let deadline = Instant::now() + quiet_after;
    while let Some(left) = deadline.checked_duration_since(Instant::now()) {
        match output.recv_timeout(left) {
            Ok(()) => {}
            Err(RecvTimeoutError::Timeout) => break,
            Err(RecvTimeoutError::Disconnected) => return false,
        }
    }
    true
}

/// False when another live thread already owns `id`.
fn bind_session_id(
    inner: &ThreadSessionInner,
    thread_id: &str,
    agent_kind: &str,
    generation: ExecutionGeneration,
    id: &str,
) -> bool {
    let event = {
        let mut state = lock_unpoisoned(&inner.state);
        if state
            .sessions_by_provider_session_id
            .get(id)
            .is_some_and(|owner| owner != thread_id)
        {
            return false;
        }
        if inner.disposed.load(Ordering::Acquire) || state.pending_starts.contains_key(thread_id) {
            return true;
        }
        let session_ref = json!({ "providerSessionId": id, "discoveredAt": now_iso() });
        match state.sessions.get_mut(thread_id) {
            Some(session) if session.generation == generation => {
                session.session_ref = Some(session_ref);
                session.can_resume_with_config = true;
                let event = session.thread_state_event(false);
                state.index_session_ref(thread_id, None, Some(id));
                event
            }
            // A newer launch owns the thread now.
            Some(_) => return true,
            // The CLI stored its session on the way out.
            None => json!({
                "type": "thread-state",
                "threadId": thread_id,
                "agentKind": agent_kind,
                "status": "inactive",
                "attention": "none",
                "sessionRef": session_ref,
                "canResumeWithConfig": true,
                "updatedAt": now_iso(),
            }),
        }
    };
    inner.publish_thread_state(&event);
    true
}
