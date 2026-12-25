//! Thread folders that hold a checkout of several repositories.
//!
//! The rows in `worktree_repositories` are written before the disk is touched
//! and say what Poracode made. Nothing else is ever deleted.

mod choice;
mod confirmed;
mod loose;
mod plan;
mod projects;
mod removal;

pub(crate) use choice::Parent;
pub use confirmed::ConfirmedWork;
pub(crate) use projects::is_own_project_folder;

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

use poracode_hostdb_writer::writer::repositories::WorktreeRepositoryRow as Row;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::checkpoint_set::{place_of, stored_location};
use super::discovery::{self, Probe};
use super::*;
use crate::native_supervisor::git_workspace::{
    GitWorkspaceService, NewCheckout, SavedChanges, StepError,
};
use crate::settings_authority::SettingsAuthority;
use loose::{copy_loose, loose_at_risk, read_loose, refuse_link, remove_plain_folder};
use plan::{in_project_order, pick, selections};

const CREATING: &str = "creating";
const READY: &str = "ready";
const REMOVING: &str = "removing";

pub(crate) struct WorktreeSet {
    db: Arc<EmbeddedDb>,
    repositories: Arc<Repositories>,
    git: Arc<GitWorkspaceService>,
    settings: Option<Arc<SettingsAuthority>>,
    events: Arc<EventBus>,
    /// One operation at a time per request key and per thread folder.
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Held from choosing a name until the rows that reserve it are saved.
    planning: Mutex<()>,
    #[cfg(test)]
    fault: Mutex<Option<(String, bool)>>,
}

/// A new thread folder, whose sources still hold the changes copied into it.
pub(crate) struct Made {
    pub(crate) result: Value,
    steps: Vec<Step>,
}

impl Made {
    pub(crate) fn has_changes(&self) -> bool {
        self.steps.iter().any(|step| step.changes.is_some())
    }
}

/// One checkout to make.
struct Step {
    row: Row,
    source: ProjectLocation,
    /// The ref that named the base commit.
    base: String,
    copy_patterns: Vec<String>,
    /// Paths inside the source that belong to other repositories.
    source_inside: Vec<String>,
    changes: Option<SavedChanges>,
}

struct Selected {
    repository: ProjectRepository,
    base: String,
    commit: String,
}

/// Loose files by name with their SHA-256.
type Loose = Map<String, Value>;

impl WorktreeSet {
    pub(crate) fn new(
        db: Arc<EmbeddedDb>,
        repositories: Arc<Repositories>,
        git: Arc<GitWorkspaceService>,
        settings: Option<Arc<SettingsAuthority>>,
        events: Arc<EventBus>,
    ) -> Self {
        Self {
            db,
            repositories,
            git,
            settings,
            events,
            locks: Mutex::default(),
            planning: Mutex::default(),
            #[cfg(test)]
            fault: Mutex::default(),
        }
    }

    pub(crate) fn handles_method(method: &str) -> bool {
        matches!(
            method,
            "createProjectFromFolders"
                | "listWorktreeRepositories"
                | "createRepositoryWorktree"
                | "addWorktreeRepositories"
                | "inspectWorktreeRemoval"
                | "restoreRepositoryBranch"
        )
    }

    /// Runs one of the procedures above. `None` for any other method.
    pub(crate) fn run(&self, method: &str, payload: &Value) -> Option<Outcome<Value>> {
        if !Self::handles_method(method) {
            return None;
        }
        let run = || {
            if method == "createProjectFromFolders" {
                return self.create_project(payload);
            }
            let project = text(payload, "projectId")?;
            match method {
                "createRepositoryWorktree" => self.create(project, payload),
                "addWorktreeRepositories" => {
                    self.add(project, text(payload, "worktreePath")?, payload)
                }
                "listWorktreeRepositories" => self.list(project, text(payload, "worktreePath")?),
                "inspectWorktreeRemoval" => self.inspect(project, text(payload, "worktreePath")?),
                _ => self.restore_branch(
                    project,
                    text(payload, "worktreePath")?,
                    text(payload, "repositoryId")?,
                ),
            }
        };
        Some(run())
    }

    // -- Create -------------------------------------------------------------

    /// Makes a folder with a checkout of every selected repository on one new
    /// branch, or changes nothing.
    pub(crate) fn create(&self, project_id: &str, payload: &Value) -> Outcome<Value> {
        let made = self.make(project_id, payload)?;
        if payload["keepChangesInSource"] != true {
            self.clear_sources(&made);
        }
        Ok(made.result)
    }

    /// [`Self::create`] without taking the changes out of their sources.
    pub(crate) fn make(&self, project_id: &str, payload: &Value) -> Outcome<Made> {
        let key = text(payload, "operationKey")?;
        let selections = selections(payload)?;
        let operation = self.lock_for(&format!("operation|{project_id}|{key}"));
        let _operation = lock(&operation);
        if let Some(done) = self.finished(project_id, key, |rows| {
            let wanted: HashSet<&str> = selections.iter().map(|(id, _)| id.as_str()).collect();
            let made: HashSet<&str> = rows.iter().map(|row| row.repository_id.as_str()).collect();
            // The root is added by the host when the caller leaves it out.
            made.iter()
                .all(|id| *id == ROOT_REPOSITORY_ID || wanted.contains(id))
                && wanted.is_subset(&made)
        })? {
            return Ok(Made {
                result: self.created(&done)?,
                steps: Vec::new(),
            });
        }

        let project = self.project(project_id)?;
        let location = self.repositories.location(project_id)?;
        // Git would use the repository around a folder that lost its own.
        let view = self.repositories.list(project_id, true)?;
        let transfer = payload["transferUncommitted"] == true;
        let mut chosen = pick(&view, &selections)?;
        if let Some(root) = view
            .repositories
            .iter()
            .find(|entry| entry.source == Source::Root)
            && !chosen
                .iter()
                .any(|(entry, _)| entry.id == ROOT_REPOSITORY_ID)
        {
            let base = self.default_base(&project, root, transfer)?;
            chosen.insert(0, (root.clone(), base));
        }
        in_project_order(&view, &mut chosen);
        let selected = self.resolve_bases(chosen)?;
        let has_root = selected[0].repository.id == ROOT_REPOSITORY_ID;
        if has_root && (selected.len() > 1 || view.repositories.iter().any(|entry| entry.submodule))
        {
            self.require_guard(&location, &selected[0].repository.name)?;
        }
        let changes = if transfer {
            self.read_changes(&view, &selected)?
        } else {
            selected.iter().map(|_| None).collect()
        };
        let loose = if !has_root && view.layout == Layout::Folder {
            read_loose(&location).map_err(|error| {
                git_failed(
                    &location.project_name(),
                    "its files could not be read",
                    error,
                )
            })?
        } else {
            Loose::new()
        };

        let planning = lock(&self.planning);
        let (branch, folder) = self.choose_name(
            &project,
            &location,
            &view,
            &selected,
            payload["branch"].as_str(),
        )?;
        let place = location.with_worktree_path(&folder);
        let names = self.added_names(&view, &selected, loose.keys().cloned().collect())?;
        let mut steps = self.steps(
            project_id, &place, &branch, key, &view, selected, names, changes,
        );
        if let Some(root) = steps
            .iter_mut()
            .find(|step| step.row.repository_id == ROOT_REPOSITORY_ID)
            && root.copy_patterns.is_empty()
        {
            root.copy_patterns = strings(&project["scripts"]["worktreeCopyPatterns"]);
        }
        if !loose.is_empty() {
            steps[0].row.copied_files = Some(Value::Object(loose.clone()));
        }
        self.save(&steps, CREATING)?;
        drop(planning);

        let holder = self.lock_for(&self.folder_key(&location, &folder));
        let _holder = lock(&holder);
        self.finish(&steps, |set| {
            set.fault("rows")?;
            if !has_root {
                set.git
                    .create_parent_folder(&location, &folder)
                    .and_then(|()| {
                        std::fs::create_dir(place.host_path(&folder))
                            .map_err(|error| format!("The folder cannot be created: {error}"))
                    })
                    .map_err(|error| {
                        git_failed(
                            &location.project_name(),
                            "the thread folder could not be created",
                            error,
                        )
                    })?;
            }
            set.build(&place, &steps)?;
            copy_loose(&location, &place, &loose).map_err(|error| {
                git_failed(
                    &location.project_name(),
                    "its files could not be copied",
                    error,
                )
            })?;
            set.fault("loose")
        })?;
        // The root is part of every thread, so it is named only when alone.
        let used: Vec<String> = steps
            .iter()
            .map(|step| step.row.repository_id.clone())
            .filter(|id| steps.len() == 1 || id != ROOT_REPOSITORY_ID)
            .collect();
        if let Err(error) = self.db.set_project_repository_selection(project_id, &used) {
            eprintln!(
                "[repositories] the selection was not saved: {}",
                error.message
            );
        }
        self.changed();
        let rows: Vec<Row> = steps.iter().map(|step| step.row.clone()).collect();
        Ok(Made {
            result: self.created(&rows)?,
            steps,
        })
    }

    /// Takes a new thread folder back, with its branches. The sources still
    /// have their changes.
    pub(crate) fn take_back(&self, made: &Made) -> Result<(), String> {
        let Some(first) = made.steps.first() else {
            return Err("an earlier attempt made the folder".to_owned());
        };
        let folder = &first.row.worktree_path;
        let place = first.source.with_worktree_path(folder);
        let holder = self.lock_for(&self.folder_key(&place, folder));
        let _holder = lock(&holder);
        let rows = self
            .rows_at(&place, folder)
            .map_err(|error| error.message)?;
        if rows.len() != made.steps.len() {
            return Err("other repositories were added to the folder".to_owned());
        }
        self.set_state(&rows, CREATING)
            .map_err(|error| error.message)?;
        self.git.close_processes_in(&place, folder)?;
        self.roll_back(&rows).map_err(|error| {
            eprintln!("[repositories] a thread folder was not removed: {error}");
            "it could not be removed completely.".to_owned()
        })?;
        self.changed();
        Ok(())
    }

    /// The folder of an operation that still has rows.
    pub(crate) fn folder_of_operation(&self, key: &str) -> Option<String> {
        let rows = self.db.worktree_repositories(None, None).ok()?;
        rows.into_iter()
            .find(|row| row.operation_key.as_deref() == Some(key))
            .map(|row| row.worktree_path)
    }

    /// Adds repositories to the folder of a thread, on the thread's branch.
    pub(crate) fn add(
        &self,
        project_id: &str,
        worktree_path: &str,
        payload: &Value,
    ) -> Outcome<Value> {
        let key = text(payload, "operationKey")?;
        let selections = selections(payload)?;
        let location = self.repositories.location(project_id)?;
        // First, as in `make`: a request that still runs is not one cut short.
        let operation = self.lock_for(&format!("operation|{project_id}|{key}"));
        let _operation = lock(&operation);
        let holder = self.lock_for(&self.folder_key(&location, worktree_path));
        let _holder = lock(&holder);
        let known = self.rows_at(&location, worktree_path)?;
        if known.iter().any(|row| row.project_id != project_id) {
            return Err(folder_not_found());
        }
        if let Some(done) = self.finished(project_id, key, |rows| {
            let made: HashSet<&str> = rows.iter().map(|row| row.repository_id.as_str()).collect();
            rows.iter()
                .all(|row| known.iter().any(|known| known == row))
                && selections.len() == made.len()
                && selections.iter().all(|(id, _)| made.contains(id.as_str()))
        })? {
            return self.list(project_id, &done[0].worktree_path);
        }

        let mut known = self.rows_at(&location, worktree_path)?;
        if known.iter().any(|row| row.state == REMOVING) {
            return Err(CommandError::new(
                409,
                "repository_worktree_busy",
                "This thread folder is being removed.",
            ));
        }
        let view = self.repositories.list(project_id, true)?;
        // A folder with only the root repository has no rows yet.
        let adopted = known.is_empty();
        if adopted {
            known.push(self.adopt(project_id, &location, worktree_path, &view)?);
        }
        let folder = known[0].worktree_path.clone();
        let place = location.with_worktree_path(&folder);
        let root = known
            .iter()
            .find(|row| row.repository_id == ROOT_REPOSITORY_ID)
            .cloned();
        let branch = root.as_ref().unwrap_or(&known[0]).branch.clone();
        let mut chosen = pick(&view, &selections)?;
        in_project_order(&view, &mut chosen);
        if let Some((entry, _)) = chosen
            .iter()
            .find(|(entry, _)| known.iter().any(|row| row.repository_id == entry.id))
        {
            return Err(CommandError::new(
                409,
                "repository_already_in_thread",
                format!("{} is already in this thread.", entry.name),
            ));
        }
        let selected = self.resolve_bases(chosen)?;
        if let Some(outside) = selected.iter().find(|entry| !entry.repository.submodule)
            && let Some(around) = self.repository_around(&location, &view, &folder)
        {
            return Err(failed(
                &outside.repository.name,
                format!(
                    "this thread folder is inside the repository {around}, where only its submodules can be added. Start a new thread to use both."
                ),
            ));
        }
        for entry in &selected {
            if !self
                .git
                .branch_is_free(&entry.repository.location, &branch)
                .map_err(|error| git_failed(&entry.repository.name, READ_BRANCHES, error))?
            {
                return Err(CommandError::new(
                    409,
                    "repository_branch_taken",
                    format!(
                        "{} already has a branch {branch}. Rename or delete it to add the repository to this thread.",
                        entry.repository.name
                    ),
                ));
            }
        }
        if root.is_some() {
            self.require_guard(&place, &place.project_name())?;
        }

        let planning = lock(&self.planning);
        let mut taken = folder_names(&place)
            .map_err(|error| git_failed(&place.project_name(), READ_FOLDER, error))?;
        // Also those whose checkout is missing now.
        taken.extend(paths_inside(
            &place,
            known.iter().map(|row| &row.checkout_path),
        ));
        let names = self.added_names(&view, &selected, taken)?;
        let changes = selected.iter().map(|_| None).collect();
        let steps = self.steps(
            project_id, &place, &branch, key, &view, selected, names, changes,
        );
        for step in &steps {
            if !is_free_folder(&place.host_path(&step.row.checkout_path)) {
                return Err(failed(
                    &step.row.name,
                    format!("{} is not empty.", step.row.checkout_path),
                ));
            }
        }
        if adopted {
            // Rows are stored by path alone.
            let elsewhere = self
                .db
                .worktree_repositories(Some(&folder), None)
                .map_err(database)?;
            if !elsewhere.is_empty() {
                return Err(CommandError::new(
                    409,
                    "repository_worktree_failed",
                    "Another WSL distribution has a thread folder with the same path.",
                ));
            }
            self.db
                .save_worktree_repositories(&known)
                .map_err(database)?;
        }
        let saved = self.save(&steps, CREATING);
        drop(planning);
        let done = saved.and_then(|()| {
            self.finish(&steps, |set| {
                set.fault("rows")?;
                if root.is_some() {
                    set.guard(&place)?;
                    set.keep_out_of_root(&place)?;
                    set.fault("guard")?;
                }
                set.build(&place, &steps)
            })
        });
        if let Err(error) = done {
            // Without the new repositories this is an ordinary worktree again.
            if adopted
                && self
                    .rows_at(&location, &folder)
                    .is_ok_and(|rows| rows == known)
            {
                let _ = self.db.delete_worktree_repositories(&folder, None);
                if let Err(error) = self.git.unguard_submodules(&place) {
                    eprintln!("[repositories] submodule settings were kept: {error}");
                }
            }
            return Err(error);
        }
        self.changed();
        self.list(project_id, &folder)
    }

    /// The root row of a worktree that was made before it held other
    /// repositories.
    fn adopt(
        &self,
        project_id: &str,
        location: &ProjectLocation,
        worktree_path: &str,
        view: &ProjectRepositories,
    ) -> Outcome<Row> {
        let root = view
            .repositories
            .iter()
            .find(|entry| entry.source == Source::Root)
            .ok_or_else(folder_not_found)?;
        let place = location.with_worktree_path(worktree_path);
        let read = |error: String| git_failed(&root.name, READ_FOLDER, error);
        if !self
            .git
            .is_registered_worktree(location, worktree_path)
            .map_err(read)?
        {
            return Err(folder_not_found());
        }
        let branch = self
            .git
            .checked_out_branch(&place)
            .map_err(read)?
            .ok_or_else(|| failed(&root.name, "the thread folder is not on a branch"))?;
        let (kind, distro) = place_of(location);
        Ok(Row {
            worktree_path: worktree_path.to_owned(),
            repository_id: ROOT_REPOSITORY_ID.to_owned(),
            project_id: project_id.to_owned(),
            name: root.name.clone(),
            location_kind: kind,
            location_distro: distro,
            source_path: location.posix_path().to_owned(),
            checkout_path: worktree_path.to_owned(),
            branch,
            base_ref: None,
            base_commit: None,
            // One the user made by hand stays when the thread goes.
            created_by_us: self.git.made_worktree(location, worktree_path),
            state: READY.to_owned(),
            operation_key: None,
            copied_files: None,
        })
    }

    /// Runs the steps after the rows were saved. A failure takes back what they
    /// made; success makes all rows `ready` at once.
    fn finish(&self, steps: &[Step], work: impl FnOnce(&Self) -> Outcome<()>) -> Outcome<()> {
        let result = work(self)
            .and_then(|()| self.fault("ready"))
            .and_then(|()| self.save(steps, READY));
        let Err(mut error) = result else {
            return Ok(());
        };
        #[cfg(test)]
        if error.code == "crash" {
            return Err(error);
        }
        let rows: Vec<Row> = steps.iter().map(|step| step.row.clone()).collect();
        if let Err(left) = self.roll_back(&rows) {
            eprintln!("[repositories] a new thread folder was not removed: {left}");
            error.message = format!(
                "{} Not everything could be removed.",
                error.message.trim_end()
            );
        }
        Err(error)
    }

    /// Makes the checkouts: the root, its guard, the others, their files.
    fn build(&self, place: &ProjectLocation, steps: &[Step]) -> Outcome<()> {
        let make = |step: &Step| -> Outcome<()> {
            self.git
                .add_owned_checkout(&NewCheckout {
                    source: &step.source,
                    path: &step.row.checkout_path,
                    branch: &step.row.branch,
                    start_commit: step.row.base_commit.as_deref().unwrap_or_default(),
                    base_ref: &step.base,
                    owner_token: &token(&step.row).unwrap_or_default(),
                })
                .map_err(|error| {
                    git_failed(&step.row.name, "its checkout could not be created", error)
                })?;
            self.fault(&format!("repository:{}", step.row.repository_id))
        };
        let (root, others): (Vec<&Step>, Vec<&Step>) = steps
            .iter()
            .partition(|step| step.row.repository_id == ROOT_REPOSITORY_ID);
        for step in root {
            make(step)?;
            self.guard(place)?;
            self.keep_out_of_root(place)?;
            self.fault("guard")?;
        }
        first_error(for_each_repository(&others, |step| make(step)))?;
        first_error(for_each_repository(steps, |step| {
            if !step.copy_patterns.is_empty() {
                self.git.copy_ignored_files(
                    &step.source,
                    &step.row.checkout_path,
                    &step.copy_patterns,
                );
            }
            Ok(())
        }))?;
        self.fault("copy")?;
        first_error(for_each_repository(steps, |step| {
            let Some(changes) = &step.changes else {
                return Ok(());
            };
            let target = step.source.with_worktree_path(&step.row.checkout_path);
            let inside = paths_inside(&target, steps.iter().map(|step| &step.row.checkout_path));
            self.git
                .apply_changes(&target, changes, &inside)
                .map_err(|error| git_failed(&step.row.name, COPY_CHANGES, error))
        }))?;
        self.fault("transfer")
    }

    fn guard(&self, place: &ProjectLocation) -> Outcome<()> {
        self.git.guard_submodules(place).map_err(|error| {
            eprintln!("[repositories] a thread folder is not protected: {error}");
            guard_unsupported("Git did not accept the settings.")
        })
    }

    fn require_guard(&self, location: &ProjectLocation, name: &str) -> Outcome<()> {
        let supported = self
            .git
            .supports_guard(location)
            .map_err(|error| git_failed(name, READ_FOLDER, error))?;
        if supported && self.fault("old git").is_ok() {
            return Ok(());
        }
        Err(guard_unsupported("This version of Git is too old."))
    }

    /// Repositories in the thread's root worktree that are not its submodules
    /// must neither show there as untracked files nor get into its commits.
    /// Also takes over what the user changed in the global ignore file.
    fn keep_out_of_root(&self, place: &ProjectLocation) -> Outcome<()> {
        let rows = self.rows_at(place, place.posix_path())?;
        let root = rows
            .iter()
            .find(|row| row.repository_id == ROOT_REPOSITORY_ID);
        let Some(root) = root else { return Ok(()) };
        let inside = paths_inside(place, rows.iter().map(|row| &row.checkout_path));
        self.git
            .not_submodules(place, inside)
            .map_err(StepError::from)
            .and_then(|inside| self.git.exclude_from_root(place, &inside))
            .map_err(|error| {
                git_failed(
                    &root.name,
                    "the other repositories could not be left out of it",
                    error,
                )
            })
    }

    /// Before an agent starts in a thread folder.
    pub(crate) fn refresh_root(&self, project_id: &str, worktree_path: &str) -> Outcome<()> {
        let location = self.repositories.location(project_id)?;
        let holder = self.lock_for(&self.folder_key(&location, worktree_path));
        let _holder = lock(&holder);
        self.keep_out_of_root(&location.with_worktree_path(worktree_path))
    }

    /// The changes are in the thread now. A source that was edited meanwhile
    /// keeps its files; the names of those are returned.
    pub(crate) fn clear_sources(&self, made: &Made) -> Vec<String> {
        for_each_repository(&made.steps, |step| {
            let changes = step.changes.as_ref()?;
            match self
                .git
                .clear_changes(&step.source, changes, &step.source_inside)
            {
                Ok(true) => return None,
                Ok(false) => eprintln!(
                    "[repositories] {} changed while its files were copied, so they stay there too",
                    step.row.name
                ),
                Err(error) => eprintln!(
                    "[repositories] the copied changes of {} could not be cleared: {}",
                    step.row.name, error.detail
                ),
            }
            Some(step.row.name.clone())
        })
        .into_iter()
        .flatten()
        .collect()
    }

    fn read_changes(
        &self,
        view: &ProjectRepositories,
        selected: &[Selected],
    ) -> Outcome<Vec<Option<SavedChanges>>> {
        for_each_repository(selected, |entry| {
            let source = &entry.repository.location;
            let inside = known_inside(view, source);
            if !self.has_movable_changes(&entry.repository, &inside)? {
                return Ok(None);
            }
            self.git
                .save_changes(source, &inside)
                .map(Some)
                .map_err(|error| git_failed(&entry.repository.name, COPY_CHANGES, error))
        })
        .into_iter()
        .collect()
    }

    /// Refuses to move changes that cannot leave their repository, before
    /// anything happens.
    pub(crate) fn check_changes(&self, project_id: &str, payload: &Value) -> Outcome<()> {
        let view = self.repositories.list(project_id, false)?;
        let mut chosen: Vec<ProjectRepository> = pick(&view, &selections(payload)?)?
            .into_iter()
            .map(|(entry, _)| entry)
            .collect();
        // The root is part of every thread.
        if !chosen.iter().any(|entry| entry.id == ROOT_REPOSITORY_ID) {
            let root = view.repositories.iter();
            chosen.extend(root.filter(|entry| entry.source == Source::Root).cloned());
        }
        first_error(for_each_repository(&chosen, |entry| {
            let inside = known_inside(&view, &entry.location);
            self.has_movable_changes(entry, &inside).map(drop)
        }))
    }

    /// Whether there are changes to move. Changes that cannot leave their
    /// repository are an error.
    fn has_movable_changes(&self, entry: &ProjectRepository, inside: &[String]) -> Outcome<bool> {
        let source = &entry.location;
        let unread = |error: String| git_failed(&entry.name, COPY_CHANGES, error);
        if !self
            .git
            .has_changes(source, inside, false)
            .map_err(unread)?
        {
            return Ok(false);
        }
        let refused = |reason: String| {
            CommandError::new(
                409,
                "repository_changes_not_movable",
                format!("{}: {reason}", entry.name),
            )
        };
        if let Some(operation) = self.git.operation_in_progress(source).map_err(unread)? {
            return Err(refused(format!(
                "finish or abort the {operation} before moving its changes."
            )));
        }
        if self.git.is_subfolder(source).map_err(unread)? {
            return Err(refused(
                "changes cannot be moved out of a folder inside a larger repository.".to_owned(),
            ));
        }
        Ok(true)
    }

    // -- Read ---------------------------------------------------------------

    /// What an earlier request with this key made. One that was cut short is
    /// taken back first, so the caller starts again.
    fn finished(
        &self,
        project_id: &str,
        key: &str,
        same: impl FnOnce(&[Row]) -> bool,
    ) -> Outcome<Option<Vec<Row>>> {
        let mut rows = self
            .db
            .worktree_repositories(None, Some(project_id))
            .map_err(database)?;
        rows.retain(|row| row.operation_key.as_deref() == Some(key));
        if rows.is_empty() {
            return Ok(None);
        }
        if rows.iter().any(|row| row.state == CREATING) {
            self.recover_creating(&rows).map_err(|error| {
                CommandError::new(
                    409,
                    "repository_worktree_failed",
                    format!("An earlier attempt could not be cleaned up: {error}"),
                )
            })?;
            return Ok(None);
        }
        if !same(&rows) {
            return Err(CommandError::new(
                409,
                "repository_operation_conflict",
                "This operation key was used for other repositories.",
            ));
        }
        Ok(Some(rows))
    }

    fn created(&self, rows: &[Row]) -> Outcome<Value> {
        let first = rows.first().ok_or_else(folder_not_found)?;
        Ok(json!({
            "worktreePath": first.worktree_path,
            "branch": first.branch,
            "repositories": self.list(&first.project_id, &first.worktree_path)?,
        }))
    }

    /// The repositories of a thread folder as they are on disk now. A worktree
    /// without rows holds the root repository only.
    pub(crate) fn list(&self, project_id: &str, worktree_path: &str) -> Outcome<Value> {
        let location = self.repositories.location(project_id)?;
        let mut rows = self.rows_at(&location, worktree_path)?;
        rows.retain(|row| row.project_id == project_id);
        if rows.is_empty() {
            if !self.is_known_folder(project_id, &location, worktree_path) {
                return Ok(json!([]));
            }
            let checkouts = self
                .repositories
                .checkouts(project_id, Some(worktree_path))?;
            let listed: Vec<Value> = checkouts
                .list
                .iter()
                .map(|checkout| {
                    let mut entry = json!({
                        "repositoryId": checkout.repository_id,
                        "name": checkout.name,
                        "location": checkout.location,
                        "branch": checkout.branch.clone().unwrap_or_default(),
                        "createdByUs": false,
                        "state": READY,
                    });
                    if let Some(branch) = &checkout.branch {
                        entry["currentBranch"] = json!(branch);
                    }
                    entry
                })
                .collect();
            return Ok(json!(listed));
        }
        let place = location.with_worktree_path(worktree_path);
        let paths: Vec<String> = rows.iter().map(|row| row.checkout_path.clone()).collect();
        let probes = discovery::probe_folders(&place, &paths).map_err(unreadable)?;
        rows.iter()
            .zip(probes)
            .map(|(row, probe)| describe(&place, row, &probe))
            .collect::<Outcome<Vec<_>>>()
            .map(|listed| json!(listed))
    }

    /// Checks the thread's branch out again after something moved a repository
    /// away from it.
    pub(crate) fn restore_branch(
        &self,
        project_id: &str,
        worktree_path: &str,
        repository_id: &str,
    ) -> Outcome<Value> {
        let location = self.repositories.location(project_id)?;
        let holder = self.lock_for(&self.folder_key(&location, worktree_path));
        let _holder = lock(&holder);
        let mut rows = self.rows_at(&location, worktree_path)?;
        rows.retain(|row| row.project_id == project_id);
        let row = rows
            .iter()
            .find(|row| row.repository_id == repository_id)
            .ok_or_else(|| {
                CommandError::new(
                    404,
                    "repository_not_found",
                    "This repository is not in the thread.",
                )
            })?;
        let refused = |reason: String| {
            CommandError::new(
                409,
                "repository_branch_restore_refused",
                format!("{}: {reason}", row.name),
            )
        };
        if row.state != READY {
            return Err(refused("the checkout is not ready.".to_owned()));
        }
        let checkout = location.with_worktree_path(&row.checkout_path);
        let probe = || {
            discovery::probe_folders(&location, std::slice::from_ref(&row.checkout_path))
                .map_err(unreadable)
                .map(|mut probes| probes.pop().unwrap_or(Probe::Missing))
        };
        if !matches!(probe()?, Probe::Ready(_)) {
            return Err(refused("the checkout is missing.".to_owned()));
        }
        let current = self
            .git
            .checked_out_branch(&checkout)
            .map_err(|error| git_failed(&row.name, READ_BRANCHES, error))?;
        if current.as_deref() != Some(row.branch.as_str()) {
            let inside = paths_inside(&checkout, rows.iter().map(|row| &row.checkout_path));
            if let Some(reason) = self
                .git
                .switch_blocker(&checkout, &row.branch, &inside)
                .map_err(|error| git_failed(&row.name, READ_BRANCHES, error))?
            {
                return Err(refused(reason));
            }
            self.git
                .switch_back(&checkout, &row.branch)
                .map_err(refused)?;
        }
        describe(&location, row, &probe()?)
    }

    // -- Shared -------------------------------------------------------------

    fn project(&self, project_id: &str) -> Outcome<Value> {
        if project_id == HOME_PROJECT_ID {
            return Err(invalid("This project has no repositories."));
        }
        let project = self
            .db
            .execute_op("read_project", &json!({ "id": project_id }))
            .map_err(database)?;
        if project.is_null() {
            return Err(CommandError::new(
                404,
                "project_not_found",
                "Project not found.",
            ));
        }
        Ok(project)
    }

    /// Whether a folder without rows is a worktree of the project or of one of
    /// its threads. No other folder is looked into for a client.
    fn is_known_folder(&self, project_id: &str, location: &ProjectLocation, path: &str) -> bool {
        self.db
            .worktree_group_threads(project_id, path)
            .is_ok_and(|threads| !threads.is_empty())
            || self
                .git
                .is_registered_worktree(location, path)
                .unwrap_or(false)
    }

    /// Every row of a thread folder, in any state.
    fn rows_at(&self, location: &ProjectLocation, worktree_path: &str) -> Outcome<Vec<Row>> {
        let wanted = self.folder_key(location, worktree_path);
        let mut rows = self
            .db
            .worktree_repositories(None, None)
            .map_err(database)?;
        rows.retain(|row| {
            row_location(row)
                .is_some_and(|place| self.folder_key(&place, &row.worktree_path) == wanted)
        });
        Ok(rows)
    }

    fn folder_key(&self, location: &ProjectLocation, path: &str) -> String {
        let (kind, distro) = place_of(location);
        format!(
            "folder|{kind}|{}|{}",
            distro.unwrap_or_default().to_lowercase(),
            comparable_worktree_path(location, path)
        )
    }

    fn lock_for(&self, key: &str) -> Arc<Mutex<()>> {
        let mut locks = lock(&self.locks);
        // Nobody waits for a lock that only this map holds.
        locks.retain(|_, held| Arc::strong_count(held) > 1);
        Arc::clone(locks.entry(key.to_owned()).or_default())
    }

    fn changed(&self) {
        if let Err(error) =
            crate::project_commands::publish_projects_changed(&self.db, &self.events)
        {
            eprintln!("[repositories] change notice failed: {error}");
        }
    }

    #[cfg(not(test))]
    #[allow(clippy::unused_self, clippy::unnecessary_wraps)]
    fn fault(&self, _step: &str) -> Outcome<()> {
        Ok(())
    }

    /// Stops at a named step: as a failure, or as if the host had died there.
    #[cfg(test)]
    fn fault(&self, step: &str) -> Outcome<()> {
        match &*lock(&self.fault) {
            Some((at, crash)) if at == step => Err(CommandError::new(
                409,
                if *crash {
                    "crash"
                } else {
                    "repository_worktree_failed"
                },
                format!("stopped at {step}"),
            )),
            _ => Ok(()),
        }
    }
}

/// Marks the branches a request made, in the repository itself.
fn token(row: &Row) -> Option<String> {
    let key = row.operation_key.as_deref()?;
    let digest = Sha256::digest(format!("{}\0{key}", row.project_id));
    Some(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn row_location(row: &Row) -> Option<ProjectLocation> {
    stored_location(
        &row.location_kind,
        row.location_distro.as_deref(),
        &row.source_path,
    )
}

/// Mirrors `worktreeRepositorySchema`.
fn describe(place: &ProjectLocation, row: &Row, probe: &Probe) -> Outcome<Value> {
    let mut entry = json!({
        "repositoryId": row.repository_id,
        "name": row.name,
        "location": place.with_worktree_path(&row.checkout_path),
        "branch": row.branch,
        "createdByUs": row.created_by_us,
        "state": row.state,
    });
    if let Some(base) = &row.base_ref {
        entry["baseRef"] = json!(base);
    }
    if let Some(commit) = &row.base_commit {
        entry["baseCommit"] = json!(commit);
    }
    match probe {
        Probe::Ready(git) => {
            if let Some(branch) = discovery::current_branch(place, git).map_err(unreadable)? {
                entry["currentBranch"] = json!(branch);
            }
        }
        _ => entry["missing"] = json!(true),
    }
    Ok(entry)
}

/// The project's other repositories inside `source`, relative to it.
fn known_inside(view: &ProjectRepositories, source: &ProjectLocation) -> Vec<String> {
    paths_inside(
        source,
        view.repositories
            .iter()
            .map(|entry| entry.location.posix_path()),
    )
}

fn paths_inside(
    folder: &ProjectLocation,
    paths: impl Iterator<Item = impl AsRef<str>>,
) -> Vec<String> {
    paths
        .filter_map(|path| discovery::relative_to(folder, path.as_ref()))
        .filter(|path| !path.is_empty())
        .collect()
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.as_str().map(str::to_owned))
        .collect()
}

fn first_error(results: Vec<Outcome<()>>) -> Outcome<()> {
    results.into_iter().collect()
}

/// Nothing was made, or it was removed again. Clients read a 5xx as unknown.
fn failed(name: &str, reason: impl std::fmt::Display) -> CommandError {
    CommandError::new(
        409,
        "repository_worktree_failed",
        format!("{name}: {reason}"),
    )
}

const COPY_CHANGES: &str = "its uncommitted changes could not be copied";
const READ_BRANCHES: &str = "its branches could not be read";
const READ_FOLDER: &str = "its folder could not be read";

/// Says in one sentence what happened. Git's text goes to the log.
fn git_failed(name: &str, what: &str, error: impl Into<StepError>) -> CommandError {
    let error = error.into();
    eprintln!("[repositories] {name}: {what}: {}", error.detail);
    let reason = error.reason.as_deref().unwrap_or(what);
    failed(name, format!("{reason}."))
}

fn guard_unsupported(reason: &str) -> CommandError {
    CommandError::new(
        409,
        "repository_guard_unsupported",
        format!("The repositories cannot be protected from submodule commands. {reason}"),
    )
}

fn folder_not_found() -> CommandError {
    CommandError::new(
        404,
        "repository_worktree_not_found",
        "This thread folder does not belong to the project.",
    )
}

/// Missing, or an empty folder like the one Git leaves for a submodule.
fn is_free_folder(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        Ok(meta) => {
            meta.is_dir() && std::fs::read_dir(path).is_ok_and(|mut list| list.next().is_none())
        }
    }
}

fn folder_names(place: &ProjectLocation) -> Result<Vec<String>, String> {
    std::fs::read_dir(place.fs_path())
        .and_then(|entries| {
            entries
                .map(|entry| entry.map(|entry| entry.file_name().to_string_lossy().into_owned()))
                .collect()
        })
        .map_err(|error| format!("the thread folder cannot be read: {error}"))
}

#[cfg(test)]
pub(crate) mod tests;
