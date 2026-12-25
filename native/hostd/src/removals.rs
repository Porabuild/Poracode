//! Projects and threads being removed, so nothing starts in them meanwhile.
//! Held in memory: a removal ends with the process that runs it.

use std::collections::HashMap;
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};

use serde_json::{Value, json};

#[derive(Default)]
pub(crate) struct Removals {
    state: Mutex<State>,
    prepared: Condvar,
}

/// Each id maps to how many guards hold it.
#[derive(Default)]
struct State {
    projects: HashMap<String, usize>,
    threads: HashMap<String, usize>,
    preparing: HashMap<String, usize>,
    /// Threads that go away with their project.
    hidden: HashMap<String, usize>,
}

#[derive(Clone, Copy)]
enum Kind {
    Project,
    Thread,
    Preparing,
    Hidden,
}

impl State {
    fn ids(&mut self, kind: Kind) -> &mut HashMap<String, usize> {
        match kind {
            Kind::Project => &mut self.projects,
            Kind::Thread => &mut self.threads,
            Kind::Preparing => &mut self.preparing,
            Kind::Hidden => &mut self.hidden,
        }
    }

    fn hides(&self, thread_id: &str) -> bool {
        self.threads.contains_key(thread_id) || self.hidden.contains_key(thread_id)
    }
}

/// Releases its ids when dropped.
pub(crate) struct Claim<'a> {
    removals: &'a Removals,
    kind: Kind,
    ids: Vec<String>,
}

impl Drop for Claim<'_> {
    fn drop(&mut self) {
        let mut state = self.removals.lock();
        let held = state.ids(self.kind);
        for id in &self.ids {
            if let Some(count) = held.get_mut(id) {
                *count -= 1;
                if *count == 0 {
                    held.remove(id);
                }
            }
        }
        self.removals.prepared.notify_all();
    }
}

impl Removals {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn claim(&self, state: &mut State, kind: Kind, ids: Vec<String>) -> Claim<'_> {
        for id in &ids {
            *state.ids(kind).entry(id.clone()).or_default() += 1;
        }
        Claim {
            removals: self,
            kind,
            ids,
        }
    }

    /// `None` when a removal of one of the threads is running already.
    pub(crate) fn remove_threads(&self, ids: &[String]) -> Option<Claim<'_>> {
        let mut state = self.lock();
        if ids.iter().any(|id| state.threads.contains_key(id)) {
            return None;
        }
        Some(self.claim(&mut state, Kind::Thread, ids.to_vec()))
    }

    /// The threads being removed. Clients see them as archived until their
    /// rows are gone, or until the removal fails and they come back.
    pub(crate) fn pending_threads(&self) -> Vec<String> {
        let state = self.lock();
        let ids = state.threads.keys().chain(state.hidden.keys());
        ids.cloned().collect()
    }

    /// Hides the threads of a project that is being removed. The project's own
    /// claim already keeps them from starting.
    pub(crate) fn hide_threads(&self, ids: &[String]) -> Claim<'_> {
        self.claim(&mut self.lock(), Kind::Hidden, ids.to_vec())
    }

    /// Shows a thread row as archived while the thread is being removed. The
    /// catalog reader does the same for `pendingRemovalIds`.
    pub(crate) fn overlay(&self, thread: &mut Value) {
        let removing = thread["id"]
            .as_str()
            .is_some_and(|id| self.lock().hides(id));
        if removing && thread["archived"] != true {
            thread["archived"] = json!(true);
            thread["archivedAt"] = thread["updatedAt"].clone();
        }
    }

    /// Returns once the worktrees already being prepared for the project exist,
    /// so the removal that follows takes them too.
    pub(crate) fn remove_project(&self, id: &str) -> Claim<'_> {
        let mut state = self.lock();
        let claim = self.claim(&mut state, Kind::Project, vec![id.to_owned()]);
        while state.preparing.contains_key(id) {
            state = self
                .prepared
                .wait(state)
                .unwrap_or_else(PoisonError::into_inner);
        }
        drop(state);
        claim
    }

    /// Holds off the project's removal while worktrees are prepared in it.
    /// `None` when it is being removed already.
    pub(crate) fn prepare_in_project(&self, id: &str) -> Option<Claim<'_>> {
        let mut state = self.lock();
        if state.projects.contains_key(id) {
            return None;
        }
        Some(self.claim(&mut state, Kind::Preparing, vec![id.to_owned()]))
    }

    /// True while a thread or its project is being removed.
    pub(crate) fn is_removing_thread(&self, thread_id: &str) -> bool {
        self.lock().hides(thread_id)
    }

    /// The command error code and message for a start that must not happen.
    pub(crate) fn refused_start(
        &self,
        thread_id: &str,
        project_id: Option<&str>,
    ) -> Option<(&'static str, &'static str)> {
        let state = self.lock();
        if state.threads.contains_key(thread_id) {
            Some((
                "thread_removal_in_progress",
                "This thread is being removed.",
            ))
        } else if project_id.is_some_and(|id| state.projects.contains_key(id)) {
            Some(("project_removing", "This project is being removed."))
        } else {
            None
        }
    }
}
