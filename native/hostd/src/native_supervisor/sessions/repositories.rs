//! What a thread's agent learns about the repositories it works in.

use super::*;
use crate::repositories::worktree_set::WorktreeSet;

impl ThreadSessionService {
    pub(in crate::native_supervisor) fn set_repositories(&self, set: Arc<WorktreeSet>) {
        let _ = self.inner.repositories.set(set);
    }

    /// Prepares the thread's folder for an agent and describes its
    /// repositories. `None` for a project with one repository. A thread can
    /// work without the description, so a failure is only logged.
    pub(super) fn launch_repositories(&self, thread_id: &str, payload: &Value) -> Option<String> {
        let set = self.inner.repositories.get()?;
        let thread = self
            .inner
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .unwrap_or_default();
        let text = |key: &str| {
            [&thread, payload]
                .into_iter()
                .find_map(|from| from[key].as_str().filter(|text| !text.is_empty()))
        };
        let project = text("projectId").filter(|id| *id != crate::db::HOME_PROJECT_ID)?;
        let folder = text("worktreePath");
        if let Some(folder) = folder
            && let Err(error) = set.refresh_root(project, folder)
        {
            eprintln!(
                "[repositories] {folder} was not refreshed: {}",
                error.message
            );
        }
        set.briefing(project, folder).unwrap_or_else(|error| {
            eprintln!(
                "[repositories] thread {thread_id} starts without a description: {}",
                error.message
            );
            None
        })
    }

    /// Tells the running agents of `threads` something with their next prompt.
    pub(in crate::native_supervisor) fn note_for_next_turn(&self, threads: &[String], note: &str) {
        let mut guard = lock_unpoisoned(&self.inner.state);
        for id in threads {
            if let Some(session) = guard.sessions.get_mut(id)
                && session.structured_handle.is_some()
            {
                let owed = session.repository_note.get_or_insert_default();
                if !owed.is_empty() {
                    owed.push_str("\n\n");
                }
                owed.push_str(note);
            }
        }
    }
}

impl ThreadSessionInner {
    /// The note owed with `prompt`. A command keeps its exact text, so the note
    /// waits for the prompt after it.
    pub(super) fn take_repository_note(&self, thread_id: &str, prompt: &str) -> Option<String> {
        if turn_prep::leads_with_command(prompt) {
            return None;
        }
        lock_unpoisoned(&self.state)
            .sessions
            .get_mut(thread_id)?
            .repository_note
            .take()
    }
}
