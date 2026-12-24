//! Order for the Git worktree listings that repair saved thread links. A listing
//! runs outside the database, so an older one can finish after a newer one.

use super::*;

/// Numbers the listings begun for each project.
pub(super) type Observations = Mutex<std::collections::HashMap<String, u64>>;

/// One listing, begun before Git is asked.
pub(crate) struct WorktreeObservation {
    project: String,
    number: u64,
}

impl EmbeddedDb {
    pub(crate) fn begin_worktree_observation(&self, project: &str) -> WorktreeObservation {
        let mut observations = self
            .worktree_observations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let number = observations.entry(project.to_owned()).or_default();
        *number += 1;
        WorktreeObservation {
            project: project.to_owned(),
            number: *number,
        }
    }

    /// Repairs links from what `observation` listed at `location`, unless a
    /// later listing of the project has begun since.
    pub(crate) fn reconcile_worktree_links(
        &self,
        observation: &WorktreeObservation,
        location: &Value,
        worktrees: &Value,
    ) -> Result<Value, OpError> {
        // Held through the write, so a newer listing cannot slip in between.
        let observations = self
            .worktree_observations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if observations.get(&observation.project) != Some(&observation.number) {
            return Ok(Value::Null);
        }
        self.execute_op(
            "reconcile_worktree_links",
            &serde_json::json!({
                "projectId": observation.project,
                "location": location,
                "worktrees": worktrees,
            }),
        )
    }
}
