//! Typed access to the repositories of multi-repository projects.

use poracode_hostdb_writer::writer::repositories::{
    CheckpointRefCleanup, CheckpointRepositoryRow, CheckpointTurn, ProjectRepositoryChoices,
    WorktreeRepositoryRow,
};
use serde::de::DeserializeOwned;

use super::*;

impl EmbeddedDb {
    pub fn project_repository_choices(
        &self,
        project_id: &str,
    ) -> Result<ProjectRepositoryChoices, OpError> {
        self.repository_op(
            "read_project_repositories",
            &json!({ "projectId": project_id }),
        )
    }

    /// Remembers the repositories a new thread was started with.
    pub fn set_project_repository_selection(
        &self,
        project_id: &str,
        repository_ids: &[String],
    ) -> Result<(), OpError> {
        self.repository_op(
            "set_project_repository_selection",
            &json!({ "projectId": project_id, "repositoryIds": repository_ids }),
        )
    }

    /// The checkouts of one thread folder, of one project, or all of them.
    pub fn worktree_repositories(
        &self,
        worktree_path: Option<&str>,
        project_id: Option<&str>,
    ) -> Result<Vec<WorktreeRepositoryRow>, OpError> {
        self.repository_op(
            "read_worktree_repositories",
            &json!({ "worktreePath": worktree_path, "projectId": project_id }),
        )
    }

    /// Saves all rows or none. An existing row is replaced.
    pub fn save_worktree_repositories(
        &self,
        rows: &[WorktreeRepositoryRow],
    ) -> Result<usize, OpError> {
        self.repository_op(
            "save_worktree_repositories",
            &json!({ "repositories": rows }),
        )
    }

    /// Call this only after the checkout is gone: the row is the only proof
    /// that Poracode made it.
    pub fn delete_worktree_repositories(
        &self,
        worktree_path: &str,
        repository_id: Option<&str>,
    ) -> Result<usize, OpError> {
        self.repository_op(
            "delete_worktree_repositories",
            &json!({ "worktreePath": worktree_path, "repositoryId": repository_id }),
        )
    }

    pub fn checkpoint_repositories(
        &self,
        thread_id: &str,
        checkpoint_item_id: Option<&str>,
    ) -> Result<Vec<CheckpointRepositoryRow>, OpError> {
        self.repository_op(
            "read_checkpoint_repositories",
            &json!({ "threadId": thread_id, "checkpointItemId": checkpoint_item_id }),
        )
    }

    /// Rows of every restore that was cut short, for recovery at startup.
    pub fn unsettled_checkpoint_repositories(
        &self,
    ) -> Result<Vec<CheckpointRepositoryRow>, OpError> {
        self.repository_op(
            "read_checkpoint_repositories",
            &json!({ "unsettled": true }),
        )
    }

    /// Saves all rows or none. An existing row is replaced.
    pub fn save_checkpoint_repositories(
        &self,
        rows: &[CheckpointRepositoryRow],
    ) -> Result<usize, OpError> {
        self.repository_op(
            "save_checkpoint_repositories",
            &json!({ "repositories": rows }),
        )
    }

    /// Without `repository_id`, applies to the whole checkpoint. A
    /// `safety_snapshot_ref` of `None` keeps the stored one.
    pub fn set_checkpoint_repository_phase(
        &self,
        thread_id: &str,
        checkpoint_item_id: &str,
        repository_id: Option<&str>,
        restore_phase: &str,
        safety_snapshot_ref: Option<&str>,
    ) -> Result<usize, OpError> {
        let mut params = json!({
            "threadId": thread_id,
            "checkpointItemId": checkpoint_item_id,
            "repositoryId": repository_id,
            "restorePhase": restore_phase,
        });
        if let Some(snapshot) = safety_snapshot_ref {
            params["safetySnapshotRef"] = json!(snapshot);
        }
        self.repository_op("set_checkpoint_repository_phase", &params)
    }

    /// Ends a restore for all repositories at once, whichever way it went.
    pub fn settle_checkpoint_repositories(
        &self,
        thread_id: &str,
        checkpoint_item_id: &str,
    ) -> Result<usize, OpError> {
        self.repository_op(
            "set_checkpoint_repository_phase",
            &json!({
                "threadId": thread_id,
                "checkpointItemId": checkpoint_item_id,
                "restorePhase": "none",
                "safetySnapshotRef": null,
            }),
        )
    }

    pub fn checkpoint_turns(&self, thread_id: &str) -> Result<Vec<CheckpointTurn>, OpError> {
        self.repository_op("read_checkpoint_turns", &json!({ "threadId": thread_id }))
    }

    /// Snapshot refs that no checkpoint uses any more, a batch at a time.
    pub fn checkpoint_ref_cleanup(&self) -> Result<Vec<CheckpointRefCleanup>, OpError> {
        self.repository_op("read_checkpoint_ref_cleanup", &json!({}))
    }

    pub fn finish_checkpoint_ref_cleanup(
        &self,
        refs: &[CheckpointRefCleanup],
    ) -> Result<usize, OpError> {
        self.repository_op("finish_checkpoint_ref_cleanup", &json!({ "refs": refs }))
    }

    pub fn delete_checkpoint_repositories(
        &self,
        thread_id: &str,
        checkpoint_item_id: Option<&str>,
    ) -> Result<usize, OpError> {
        self.repository_op(
            "delete_checkpoint_repositories",
            &json!({ "threadId": thread_id, "checkpointItemId": checkpoint_item_id }),
        )
    }

    fn repository_op<T: DeserializeOwned>(&self, op: &str, params: &Value) -> Result<T, OpError> {
        serde_json::from_value(self.execute_op(op, params)?)
            .map_err(|error| OpError::err(error.to_string()))
    }
}
