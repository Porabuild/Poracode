//! Correcting a run that is working, and continuing one that finished.

use std::time::{Duration, Instant};

use super::{FollowUp, SubagentRuns, lock};
use crate::native_supervisor::crossagent_spawn::Target;

/// How long an interrupted turn may take to end before the run fails.
const DRAIN: Duration = Duration::from_secs(30);

/// How long a continuation waits for the finished run's process to be gone.
const CLOSING: Duration = Duration::from_secs(15);

/// The session of a completed run.
#[derive(Clone, Debug)]
pub(crate) struct Finished {
    pub(crate) parent: String,
    pub(crate) agent: Target,
    pub(crate) label: String,
    pub(crate) session: String,
    pub(crate) spec: super::RunSpec,
}

impl SubagentRuns {
    /// Whether the parent owns this run and it has not ended.
    pub(crate) fn is_working(&self, parent: &str, id: &str) -> bool {
        lock(&self.shared.live)
            .get(id)
            .is_some_and(|run| run.parent == parent && run.outcome.is_none())
    }

    /// Correct the turn a run is working on. A provider that cannot take the
    /// text mid-turn has its turn interrupted and gets it as the next one.
    pub(crate) fn steer(&self, parent: &str, id: &str, prompt: &str) -> Result<(), String> {
        let gate = lock(&self.shared.live)
            .get(id)
            .filter(|run| run.parent == parent)
            .map(|run| std::sync::Arc::clone(&run.start_gate))
            .ok_or("This run is no longer active.")?;
        // Keeps the turn from starting or ending under the correction.
        let _gate = lock(&gate);
        let (handle, turn_id, turn) = {
            let live = lock(&self.shared.live);
            let run = live
                .get(id)
                .filter(|run| run.outcome.is_none())
                .ok_or("This run is no longer active.")?;
            if run.follow_up.is_some() {
                return Err("A correction is already being delivered.".into());
            }
            let (Some(handle), Some(turn_id)) = (run.handle.clone(), run.turn_id.clone()) else {
                return Err("This worker is still starting; try again shortly.".into());
            };
            (handle, turn_id, run.turn.clone())
        };
        if handle.supports_native_steer() {
            return handle.steer_turn(&turn_id, prompt, Some(&turn));
        }
        // Recorded first, so the interrupted turn's end is not the run's end.
        self.set_follow_up(
            id,
            Some(FollowUp {
                prompt: prompt.to_owned(),
                deadline: Instant::now() + DRAIN,
                drained: false,
            }),
        );
        let interrupted = handle.interrupt(Some(&turn_id));
        if interrupted.is_err() {
            self.set_follow_up(id, None);
        }
        interrupted
    }

    fn set_follow_up(&self, id: &str, follow_up: Option<FollowUp>) {
        if let Some(run) = lock(&self.shared.live).get_mut(id) {
            run.follow_up = follow_up;
            self.shared.changed.notify_all();
        }
    }

    /// Take the session of an owned, completed run. It is continued once.
    pub(crate) fn take_finished(&self, parent: &str, id: &str) -> Option<Finished> {
        // Its answer can be shown before its session is closed, which must come
        // first: two processes never hold one session.
        drop(
            self.shared
                .changed
                .wait_timeout_while(lock(&self.shared.live), CLOSING, |live| {
                    live.get(id)
                        .is_some_and(|run| run.parent == parent && run.outcome.is_some())
                }),
        );
        let mut finished = lock(&self.shared.finished);
        finished.get(id).filter(|run| run.parent == parent)?;
        let run = finished.remove(id)?;
        lock(&self.shared.lent).insert(id.to_owned(), run.clone());
        Some(run)
    }

    /// Give back a session whose continuation did not start.
    pub(crate) fn restore_finished(&self, id: &str, run: Finished) {
        lock(&self.shared.lent).remove(id);
        lock(&self.shared.finished).insert(id.to_owned(), run);
    }
}
