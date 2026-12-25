//! Runs in their own folder with several repositories of a project.

use super::*;
use crate::native_supervisor::NativeSupervisor;
use crate::native_supervisor::thread_folders::{FolderRequest, ThreadFolder};
use crate::repositories::worktree_set::Parent;

const GONE: &str = "The prepared CLI run is no longer available. No run was started.";

impl HostAdminService {
    /// The repositories a caller can name, for a project or a directory. Asked
    /// before anything else, so that an older owner refuses the run.
    pub(in crate::host_admin) fn handle_run_repositories(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        is_active()?;
        self.open_runs()?;
        let project_id = match opt_str(command, "directory") {
            Some(directory) => {
                let added = self.register_run_directory(directory)?;
                req_nonempty_str(
                    added["project"].as_object().unwrap_or(&Map::new()),
                    "id",
                    200,
                )?
                .to_owned()
            }
            None => req_nonempty_str(command, "projectId", 200)?.to_owned(),
        };
        let repositories = self
            .native_repositories()?
            .repositories()
            .list(&project_id, false)
            .map_err(|error| error.message)?;
        let repositories = serde_json::to_value(repositories)
            .map_err(|_| "The repositories of this project could not be read.".to_owned())?;
        Ok(json!({
            "formatVersion": HOST_RUN_FORMAT_VERSION,
            "scope": "controlled-run-repositories",
            "repositories": repositories,
        }))
    }

    /// Any other preparation of a new run, with the repositories it works in.
    pub(in crate::host_admin) fn handle_run_repositories_prepare(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let repositories = command
            .get("repositories")
            .filter(|list| list.as_array().is_some_and(|list| !list.is_empty()))
            .ok_or_else(|| "Name at least one repository.".to_owned())?;
        self.native_repositories()?;
        let (reply, directory) = self.prepare_inner_run(command, is_active)?;
        let metadata = if directory { &reply["run"] } else { &reply };
        let run = self
            .runs
            .get(metadata["runId"].as_str().unwrap_or_default())
            .ok_or_else(|| GONE.to_owned())?;
        if run.selection.resume.is_some() {
            lock_mutex(&self.runs.registry).jobs.remove(&run.id);
            return Err("A saved session keeps its own repositories.".to_owned());
        }
        self.configure_run(metadata, GONE, |state| {
            state.repositories = Some(repositories.clone());
        })?;
        Ok(reply)
    }

    fn native_repositories(&self) -> Result<&NativeSupervisor, String> {
        self.native_supervisor
            .as_deref()
            .ok_or_else(|| "This owner cannot make folders with several repositories.".to_owned())
    }

    pub(super) fn make_run_folder(&self, run: &Run) -> Result<Option<ThreadFolder>, String> {
        let Some(repositories) = run.state().repositories.clone() else {
            return Ok(None);
        };
        self.native_repositories()?
            .make_thread_folder(&FolderRequest {
                project_id: &run.selection.project_id,
                repositories: Some(&repositories),
                parent: Parent::None,
                branch: None,
                key: &run.thread_id,
                with_changes: false,
            })
            .map(Some)
            .map_err(|error| error.message)
    }

    /// Takes back the folder of a run whose thread was not saved.
    pub(super) fn remove_run_folder(
        &self,
        run: &Run,
        folder: Option<&ThreadFolder>,
        error: String,
    ) -> String {
        match (folder, &self.native_supervisor) {
            (Some(folder), Some(native)) if !self.db.thread_exists(&run.thread_id) => {
                native.remove_thread_folder_of(folder, error)
            }
            _ => error,
        }
    }

    /// A setup script that cannot start does not stop the run.
    pub(super) fn start_run_setups(&self, project: &Value, folder: Option<&ThreadFolder>) {
        if let (Some(folder), Some(native)) = (folder, &self.native_supervisor)
            && let Err(error) = native.start_repository_setups(project, &folder.path)
        {
            eprintln!("poracode-hostd: worktree setup did not start: {error}");
        }
    }
}
