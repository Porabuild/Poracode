//! Folders for threads that start without a client, in projects with several
//! repositories.

use serde_json::{Value, json};

use super::NativeSupervisor;
use crate::command::Outcome;
use crate::repositories::worktree_set::{Made, Parent};

/// Which repositories the thread asks for.
pub(crate) struct FolderRequest<'a> {
    pub(crate) project_id: &'a str,
    /// `[{ repositoryId, baseBranch? }]`, or the parent's when omitted.
    pub(crate) repositories: Option<&'a Value>,
    pub(crate) parent: Parent<'a>,
    pub(crate) branch: Option<&'a str>,
    /// A repeated request with this key gets the same folder.
    pub(crate) key: &'a str,
    /// Copies uncommitted changes. They stay in the source until
    /// [`NativeSupervisor::take_changes_from_sources`].
    pub(crate) with_changes: bool,
}

pub(crate) struct ThreadFolder {
    pub(crate) path: String,
    pub(crate) branch: String,
    /// `None` when no changes were asked for.
    pub(crate) changes_transferred: Option<bool>,
    made: Made,
}

impl NativeSupervisor {
    /// Makes the folder with every repository, or changes nothing.
    pub(crate) fn make_thread_folder(&self, request: &FolderRequest<'_>) -> Outcome<ThreadFolder> {
        let selections = self.worktree_set.choose(
            request.project_id,
            request.repositories,
            request.parent,
            request.with_changes,
        )?;
        let mut payload = json!({
            "selections": selections,
            "operationKey": request.key,
            "transferUncommitted": request.with_changes,
        });
        if let Some(branch) = request.branch {
            payload["branch"] = json!(branch);
        }
        let made = self.worktree_set.make(request.project_id, &payload)?;
        self.git_workspace.watch_repositories(request.project_id);
        let text = |key: &str| made.result[key].as_str().unwrap_or_default().to_owned();
        Ok(ThreadFolder {
            path: text("worktreePath"),
            branch: text("branch"),
            changes_transferred: request.with_changes.then(|| made.has_changes()),
            made,
        })
    }

    /// The thread runs, so the copied changes leave their sources. Returns the
    /// repositories that kept theirs.
    pub(crate) fn take_changes_from_sources(&self, folder: &ThreadFolder) -> Vec<String> {
        self.worktree_set.clear_sources(&folder.made)
    }

    /// Removes the folder of a thread that did not start. Returns `error` with
    /// what is left, if anything.
    pub(crate) fn remove_thread_folder_of(&self, folder: &ThreadFolder, error: String) -> String {
        match self.worktree_set.take_back(&folder.made) {
            Ok(()) => error,
            Err(left) => format!(
                "{error} The new thread folder {} could not be removed: {left}",
                folder.path
            ),
        }
    }

    /// The folder for a scheduled run. `None` for a project with one
    /// repository, and for one whose repositories nobody ever chose: such a run
    /// works in the project's folder, which holds all of them.
    pub(crate) fn make_scheduled_folder(
        &self,
        project_id: &str,
        stored: Option<&Value>,
        key: &str,
    ) -> Outcome<Option<ThreadFolder>> {
        if project_id == crate::db::HOME_PROJECT_ID
            || (stored.is_none() && !self.worktree_set.wants_folder(project_id)?)
        {
            return Ok(None);
        }
        self.make_thread_folder(&FolderRequest {
            project_id,
            repositories: stored,
            parent: Parent::None,
            branch: None,
            key,
            with_changes: false,
        })
        .map(Some)
    }

    /// Adds the project's last chosen repositories to a worktree that was just
    /// made of its own repository. Returns whether there are several now.
    pub(crate) fn complete_worktree(&self, project_id: &str, path: &str) -> Outcome<bool> {
        if !self.worktree_set.wants_folder(project_id)? {
            return Ok(false);
        }
        let mut chosen = self
            .worktree_set
            .choose(project_id, None, Parent::None, false)?;
        if let Some(chosen) = chosen.as_array_mut() {
            chosen.retain(|entry| entry["repositoryId"] != crate::repositories::ROOT_REPOSITORY_ID);
            if chosen.is_empty() {
                return Ok(false);
            }
        }
        self.worktree_set.add(
            project_id,
            path,
            &json!({ "selections": chosen, "operationKey": uuid::Uuid::new_v4().to_string() }),
        )?;
        self.git_workspace.watch_repositories(project_id);
        Ok(true)
    }
}
