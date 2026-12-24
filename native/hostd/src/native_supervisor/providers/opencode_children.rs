//! Sessions that OpenCode opens for the subagents of a thread's own session.

use super::*;

const MAX_CHILD_SESSIONS: usize = 256;

/// Subagents ask for permission and input under their own session, and Stop
/// reaches only the session it names, so both need the thread's child sessions.
#[derive(Default)]
pub(super) struct OpenCodeChildren {
    known: BTreeSet<String>,
    running: BTreeSet<String>,
}

impl OpenCodeChildren {
    /// Follows one server event. The stream carries every session on the
    /// server, so a session counts only once this thread's sessions launch it.
    pub(super) fn observe(&mut self, root: &str, event_type: &str, data: &Value) {
        let Some(session) = data["sessionID"].as_str() else {
            return;
        };
        let owned = session == root || self.known.contains(session);
        match event_type {
            "session.created" => {
                let parent = data["parentID"].as_str();
                if parent.is_some_and(|id| id == root || self.known.contains(id)) {
                    self.add(root, session);
                }
            }
            "session.tool.progress" | "session.tool.success" if owned => {
                let launch = matches!(data["name"].as_str(), None | Some("subagent" | "task"));
                if let Some(child) = data["metadata"]["sessionID"].as_str().filter(|_| launch) {
                    self.add(root, child);
                }
            }
            "session.execution.started" if owned && session != root => {
                self.running.insert(session.to_owned());
            }
            "session.execution.succeeded"
            | "session.execution.failed"
            | "session.execution.interrupted" => {
                self.running.remove(session);
            }
            _ => {}
        }
    }

    pub(super) fn contains(&self, session: &str) -> bool {
        self.known.contains(session)
    }

    pub(super) fn running(&self) -> Vec<String> {
        self.running.iter().cloned().collect()
    }

    fn add(&mut self, root: &str, session: &str) {
        if session != root && self.known.len() < MAX_CHILD_SESSIONS {
            self.known.insert(session.to_owned());
        }
    }
}

/// The child-session events a thread shows as its own.
pub(super) fn opencode_child_request_event(event_type: &str) -> bool {
    matches!(
        event_type,
        "permission.asked"
            | "permission.replied"
            | "form.created"
            | "form.replied"
            | "form.cancelled"
    )
}
