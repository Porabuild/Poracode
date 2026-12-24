//! Projects and threads being removed, so nothing starts in them meanwhile.
//! Held in memory: a removal ends with the process that runs it.

use std::collections::HashMap;
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};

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
}

#[derive(Clone, Copy)]
enum Kind {
    Project,
    Thread,
    Preparing,
}

impl State {
    fn ids(&mut self, kind: Kind) -> &mut HashMap<String, usize> {
        match kind {
            Kind::Project => &mut self.projects,
            Kind::Thread => &mut self.threads,
            Kind::Preparing => &mut self.preparing,
        }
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
