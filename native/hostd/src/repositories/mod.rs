//! The repositories of a project: what discovery finds, joined with what the
//! user added and chose. Desktop, standalone and remote clients share it.

pub(crate) mod briefing;
pub(crate) mod checkpoint_set;
pub(crate) mod discovery;
pub(crate) mod worktree_set;

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, MutexGuard};

use poracode_hostdb_writer::writer::OpError;
use poracode_hostdb_writer::writer::repositories::{ProjectRepositoryRow, WorktreeRepositoryRow};
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::command::{CommandError, Outcome};
use crate::db::{EmbeddedDb, HOME_PROJECT_ID};
use crate::events::EventBus;
use crate::native_supervisor::git_workspace::{
    ProjectLocation, comparable_worktree_path, exec_git_accepted,
};
use crate::native_supervisor::wsl::parse_wsl_unc_path;
use discovery::{Discovery, GitFolder, Probe};

/// The id of the repository at the project folder itself.
pub const ROOT_REPOSITORY_ID: &str = "";
const ADDED_PREFIX: &str = "added:";
const MAX_SETTING_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Layout {
    /// Only the project folder: every surface behaves as without repositories.
    Single,
    /// A repository that holds others, or has others next to it.
    Superproject,
    /// A plain folder that holds repositories.
    Folder,
    /// Nothing at the project folder; every repository was added.
    Separate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Root,
    Found,
    Added,
}

impl Source {
    fn as_str(self) -> &'static str {
        match self {
            Self::Root => "root",
            Self::Found => "found",
            Self::Added => "added",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Ready,
    Missing,
    NotDownloaded,
}

/// Mirrors `projectRepositorySchema` in `src/shared/contracts/repositories.ts`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRepository {
    pub id: String,
    pub name: String,
    pub(crate) location: ProjectLocation,
    pub source: Source,
    pub submodule: bool,
    pub state: State,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    pub hidden: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup_script: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copy_patterns: Option<Value>,
}

/// Mirrors `projectRepositoriesSchema`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRepositories {
    pub project_id: String,
    pub layout: Layout,
    pub repositories: Vec<ProjectRepository>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_selection: Option<Vec<String>>,
    /// The folder is too large to search completely.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

/// A repository of a thread, ready to use.
#[derive(Debug, Clone)]
pub(crate) struct Checkout {
    pub repository_id: String,
    pub name: String,
    pub location: ProjectLocation,
    pub submodule: bool,
    pub git: GitFolder,
    /// `None` for a detached HEAD.
    pub branch: Option<String>,
}

/// The repositories of a thread, and what its Git commands must leave alone.
#[derive(Debug, Clone, Default)]
pub(crate) struct Checkouts {
    /// The root first, if it is a repository.
    pub list: Vec<Checkout>,
    /// Repositories the thread should have, by id, that cannot be used now.
    pub unavailable: Vec<(String, String)>,
    /// Ids the user hid. They are not part of any thread.
    pub hidden: Vec<String>,
    /// Folders of every repository that is not a submodule.
    nested: Vec<String>,
}

impl Checkouts {
    /// Only the project folder: everything works as without repositories.
    pub fn is_single(&self) -> bool {
        self.nested.is_empty()
            && self.unavailable.is_empty()
            && self
                .list
                .iter()
                .all(|checkout| checkout.repository_id == ROOT_REPOSITORY_ID)
    }

    pub fn get(&self, repository_id: &str) -> Option<&Checkout> {
        self.list
            .iter()
            .find(|checkout| checkout.repository_id == repository_id)
    }

    /// Repositories inside `checkout` that its own Git commands must skip,
    /// relative to it. A submodule stays: its commit belongs to the outer one.
    pub fn nested_in(&self, checkout: &Checkout) -> Vec<String> {
        self.nested
            .iter()
            .filter_map(|path| discovery::relative_to(&checkout.location, path))
            .collect()
    }
}

/// How many repositories the host reads or snapshots at once, over all
/// projects. Git admits eight short commands, so clients keep some of them.
const FAN_OUT: usize = 4;

static FAN_OUT_SLOTS: (Mutex<usize>, std::sync::Condvar) =
    (Mutex::new(FAN_OUT), std::sync::Condvar::new());

/// Runs `work` for every item with bounded parallelism, keeping the order.
pub(crate) fn for_each_repository<T: Sync, R: Send>(
    items: &[T],
    work: impl Fn(&T) -> R + Sync,
) -> Vec<R> {
    struct Slot;
    impl Drop for Slot {
        fn drop(&mut self) {
            *lock(&FAN_OUT_SLOTS.0) += 1;
            FAN_OUT_SLOTS.1.notify_one();
        }
    }
    let one = |item: &T| {
        let mut free = FAN_OUT_SLOTS
            .1
            .wait_while(lock(&FAN_OUT_SLOTS.0), |free| *free == 0)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *free -= 1;
        drop(free);
        let _slot = Slot;
        work(item)
    };
    if items.len() < 2 {
        return items.iter().map(one).collect();
    }
    let next = std::sync::atomic::AtomicUsize::new(0);
    let worker = || {
        let mut done = Vec::new();
        loop {
            let at = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let Some(item) = items.get(at) else {
                return done;
            };
            done.push((at, one(item)));
        }
    };
    let mut done: Vec<(usize, R)> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..FAN_OUT.min(items.len()))
            .map(|_| scope.spawn(worker))
            .collect();
        workers
            .into_iter()
            .flat_map(|worker| {
                worker
                    .join()
                    .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
            })
            .collect()
    });
    done.sort_by_key(|(at, _)| *at);
    done.into_iter().map(|(_, result)| result).collect()
}

/// The cached scan of one project. Its lock is held while scanning, so clients
/// that ask at the same time share one scan.
struct Slot {
    folder: String,
    scan: Mutex<Option<Arc<Discovery>>>,
}

pub struct Repositories {
    db: Arc<EmbeddedDb>,
    events: Arc<EventBus>,
    slots: Mutex<HashMap<String, Arc<Slot>>>,
}

/// A repository together with the Git folder it was seen with.
type Entry = (ProjectRepository, Option<GitFolder>);

impl Repositories {
    pub fn new(db: Arc<EmbeddedDb>, events: Arc<EventBus>) -> Self {
        Self {
            db,
            events,
            slots: Mutex::default(),
        }
    }

    pub fn handles_method(&self, method: &str) -> bool {
        matches!(
            method,
            "listProjectRepositories"
                | "updateProjectRepository"
                | "addProjectRepository"
                | "removeProjectRepository"
        )
    }

    /// Runs one of the procedures above. `None` for any other method.
    pub fn run(&self, method: &str, payload: &Value) -> Option<Outcome<Value>> {
        if !self.handles_method(method) {
            return None;
        }
        let run = || {
            let project = text(payload, "projectId")?;
            match method {
                "listProjectRepositories" => self.list(project, payload["refresh"] == true),
                "updateProjectRepository" => {
                    self.update(project, text(payload, "repositoryId")?, &payload["patch"])
                }
                "addProjectRepository" => self.add(project, text(payload, "path")?),
                _ => self.remove(project, text(payload, "repositoryId")?),
            }
        };
        Some(run().and_then(|repositories| {
            serde_json::to_value(repositories)
                .map_err(|error| CommandError::new(500, "internal_error", error.to_string()))
        }))
    }

    /// `refresh` searches the folder again even if nothing seems to have changed.
    pub fn list(&self, project_id: &str, refresh: bool) -> Outcome<ProjectRepositories> {
        let location = self.location(project_id)?;
        self.view(project_id, &location, refresh)
    }

    /// The folder of a project as the host stores it.
    pub(crate) fn location(&self, project_id: &str) -> Outcome<ProjectLocation> {
        let project = self
            .db
            .execute_op("read_project", &json!({ "id": project_id }))
            .map_err(|error| CommandError::database(error.message))?;
        if project.is_null() {
            lock(&self.slots).remove(project_id);
            return Err(CommandError::new(
                404,
                "project_not_found",
                "Project not found.",
            ));
        }
        parse_location(&project["location"])
            .ok_or_else(|| CommandError::database("The project has no usable location."))
    }

    fn view(
        &self,
        project_id: &str,
        location: &ProjectLocation,
        refresh: bool,
    ) -> Outcome<ProjectRepositories> {
        // The home folder holds unrelated repositories and is never searched.
        if project_id == HOME_PROJECT_ID {
            return Ok(ProjectRepositories {
                project_id: project_id.to_owned(),
                layout: Layout::Single,
                repositories: Vec::new(),
                last_selection: None,
                truncated: false,
            });
        }
        let choices = self
            .db
            .project_repository_choices(project_id)
            .map_err(database)?;
        let (scan, entries) = self.entries(project_id, location, &choices.repositories, refresh)?;
        let repositories: Vec<ProjectRepository> = entries
            .into_iter()
            .map(|(repository, _)| repository)
            .collect();
        let last_selection = choices
            .last_selection
            .and_then(|ids| still_usable(ids, &repositories));
        Ok(ProjectRepositories {
            project_id: project_id.to_owned(),
            layout: layout(&repositories),
            repositories,
            last_selection,
            truncated: scan.truncated,
        })
    }

    fn entries(
        &self,
        project_id: &str,
        location: &ProjectLocation,
        rows: &[ProjectRepositoryRow],
        refresh: bool,
    ) -> Outcome<(Arc<Discovery>, Vec<Entry>)> {
        let mut scan = self.discovery(project_id, location, refresh)?;
        let mut entries = collect(location, &scan, rows)?;
        if read_branches(location, &mut entries).is_err() {
            // A repository went away without its folder's parent changing.
            scan = self.discovery(project_id, location, true)?;
            entries = collect(location, &scan, rows)?;
            read_branches(location, &mut entries).map_err(unreadable)?;
        }
        Ok((scan, entries))
    }

    /// The one answer to "which repositories does this thread have": the
    /// project's own in the main checkout, and what the host recorded for a
    /// worktree. A worktree without a record holds the root repository only.
    pub(crate) fn checkouts(
        &self,
        project_id: &str,
        worktree_path: Option<&str>,
    ) -> Outcome<Checkouts> {
        let project = self.location(project_id)?;
        if project_id == HOME_PROJECT_ID {
            return Ok(Checkouts::default());
        }
        match worktree_path {
            None => self.main_checkouts(project_id, &project),
            Some(path) => self.worktree_checkouts(project_id, &project, path),
        }
    }

    /// The checkouts of the thread that works in `folder`, a location the host
    /// resolved for this project.
    pub(crate) fn checkouts_at(
        &self,
        project_id: &str,
        folder: &ProjectLocation,
    ) -> Outcome<Checkouts> {
        let main = self.location(project_id)?.identity() == folder.identity();
        self.checkouts(project_id, (!main).then(|| folder.posix_path()))
    }

    /// The submodules of the checkout at `folder`, relative to it, that are
    /// repositories of its project. Empty for any folder that is not the root
    /// repository of a project or of a thread folder.
    pub(crate) fn submodules_at(&self, folder: &ProjectLocation) -> Vec<String> {
        let read = || -> Outcome<Vec<String>> {
            let main = self
                .db
                .execute_op("read_project_by_location", &json!({ "location": folder }))
                .map_err(database)?;
            let checkouts = if let Some(project) = main["id"].as_str() {
                self.checkouts(project, None)?
            } else {
                let rows = self
                    .db
                    .worktree_repositories(None, None)
                    .map_err(database)?;
                let path = comparable_worktree_path(folder, folder.posix_path());
                let root = rows.iter().find(|row| {
                    row.repository_id == ROOT_REPOSITORY_ID
                        && comparable_worktree_path(folder, &row.checkout_path) == path
                });
                match root {
                    Some(root) => self.checkouts(&root.project_id, Some(&root.worktree_path))?,
                    None => return Ok(Vec::new()),
                }
            };
            Ok(checkouts
                .list
                .iter()
                .filter(|checkout| checkout.submodule)
                .filter_map(|checkout| {
                    discovery::relative_to(folder, checkout.location.posix_path())
                })
                .collect())
        };
        read().unwrap_or_else(|error| {
            eprintln!(
                "[repositories] cannot tell which submodules are shown on their own: {}",
                error.message
            );
            Vec::new()
        })
    }

    /// The folders to watch besides the project's own and `worktrees`: what the
    /// watched worktrees hold, then the project's repositories with the last
    /// used ones first. The caller limits the number.
    pub(crate) fn folders_to_watch(&self, project_id: &str, worktrees: &[String]) -> Vec<String> {
        let read = || -> Outcome<Vec<String>> {
            let project = self.location(project_id)?;
            let mut paths = Vec::new();
            for row in self
                .db
                .worktree_repositories(None, Some(project_id))
                .map_err(database)?
            {
                if row.state == "ready"
                    && row.repository_id != ROOT_REPOSITORY_ID
                    && worktrees.iter().any(|path| {
                        comparable_worktree_path(&project, path)
                            == comparable_worktree_path(&project, &row.worktree_path)
                    })
                {
                    paths.push(row.checkout_path);
                }
            }
            let mut main = self.checkouts(project_id, None)?.list;
            main.retain(|checkout| checkout.repository_id != ROOT_REPOSITORY_ID);
            if !main.is_empty() {
                let recent = self
                    .db
                    .project_repository_choices(project_id)
                    .map_err(database)?
                    .last_selection
                    .unwrap_or_default();
                main.sort_by_key(|checkout| !recent.contains(&checkout.repository_id));
            }
            paths.extend(
                main.iter()
                    .map(|checkout| checkout.location.posix_path().to_owned()),
            );
            Ok(paths)
        };
        read().unwrap_or_else(|error| {
            eprintln!(
                "[repositories] cannot tell what to watch: {}",
                error.message
            );
            Vec::new()
        })
    }

    /// Whether `path` is a repository of this project outside its own folder's
    /// repository. Never trusts the path itself.
    pub(crate) fn owns_checkout(
        &self,
        project_id: &str,
        project: &ProjectLocation,
        path: &str,
    ) -> bool {
        let wanted = project.with_worktree_path(path);
        let is_wanted =
            |stored: &str| project.with_worktree_path(stored).identity() == wanted.identity();
        self.db
            .project_repository_choices(project_id)
            .is_ok_and(|choices| {
                let mut rows = choices.repositories.iter();
                rows.any(|row| row.source == "added" && is_wanted(&row.path))
            })
            || self
                .db
                .worktree_repositories(None, Some(project_id))
                .is_ok_and(|rows| rows.iter().any(|row| is_wanted(&row.checkout_path)))
            || self
                .found_repository_path(project_id, project, &wanted)
                .is_some()
    }

    fn main_checkouts(&self, project_id: &str, project: &ProjectLocation) -> Outcome<Checkouts> {
        let choices = self
            .db
            .project_repository_choices(project_id)
            .map_err(database)?;
        let (_, entries) = self.entries(project_id, project, &choices.repositories, false)?;
        let mut checkouts = Checkouts::default();
        for (entry, git) in entries {
            if let Some(git) = git {
                if entry.source != Source::Root && !entry.submodule {
                    let path = entry.location.posix_path().to_owned();
                    checkouts.nested.push(path);
                }
                if !entry.hidden {
                    checkouts.list.push(Checkout {
                        repository_id: entry.id.clone(),
                        name: entry.name,
                        location: entry.location,
                        submodule: entry.submodule,
                        git,
                        branch: entry.current_branch,
                    });
                }
            } else if !entry.hidden && entry.state == State::Missing {
                checkouts.unavailable.push((entry.id.clone(), entry.name));
            }
            if entry.hidden {
                checkouts.hidden.push(entry.id);
            }
        }
        Ok(checkouts)
    }

    fn worktree_checkouts(
        &self,
        project_id: &str,
        project: &ProjectLocation,
        worktree_path: &str,
    ) -> Outcome<Checkouts> {
        let mut rows =
            thread_folder_rows(&self.db, project_id, project, worktree_path).map_err(database)?;
        rows.retain(|row| row.state == "ready");
        let root = project.with_worktree_path(worktree_path);
        let targets: Vec<(String, String, String)> = if rows.is_empty() {
            let id = ROOT_REPOSITORY_ID.to_owned();
            vec![(id, root.project_name(), worktree_path.to_owned())]
        } else {
            rows.into_iter()
                .map(|row| (row.repository_id, row.name, row.checkout_path))
                .collect()
        };
        let submodules: Vec<String> = if targets.len() > 1 {
            let scan = self.discovery(project_id, project, false)?;
            let found = scan.found.iter().filter(|found| found.submodule);
            found.map(|found| found.path.clone()).collect()
        } else {
            Vec::new()
        };
        let paths: Vec<String> = targets.iter().map(|(_, _, path)| path.clone()).collect();
        let probes = discovery::probe_folders(&root, &paths).map_err(unreadable)?;
        let mut checkouts = Checkouts::default();
        for ((repository_id, name, path), probe) in targets.into_iter().zip(probes) {
            let Probe::Ready(git) = probe else {
                checkouts.unavailable.push((repository_id, name));
                continue;
            };
            let submodule = submodules.contains(&repository_id);
            if !submodule && repository_id != ROOT_REPOSITORY_ID {
                checkouts.nested.push(path.clone());
            }
            let branch = discovery::current_branch(&root, &git).map_err(unreadable)?;
            checkouts.list.push(Checkout {
                repository_id,
                name,
                location: project.with_worktree_path(&path),
                submodule,
                git,
                branch,
            });
        }
        Ok(checkouts)
    }

    /// Every checkout and thread folder the host recorded, of any project. No
    /// cleanup may take one away on its own.
    pub(crate) fn recorded_worktrees(&self) -> Result<Vec<WorktreeRepositoryRow>, String> {
        self.db
            .worktree_repositories(None, None)
            .map_err(|error| error.message)
    }

    fn discovery(
        &self,
        project_id: &str,
        location: &ProjectLocation,
        refresh: bool,
    ) -> Outcome<Arc<Discovery>> {
        let folder = location.identity();
        let slot = {
            let mut slots = lock(&self.slots);
            match slots.get(project_id).filter(|slot| slot.folder == folder) {
                Some(slot) => Arc::clone(slot),
                None => {
                    let slot = Arc::new(Slot {
                        folder,
                        scan: Mutex::default(),
                    });
                    slots.insert(project_id.to_owned(), Arc::clone(&slot));
                    slot
                }
            }
        };
        let mut scan = lock(&slot.scan);
        if !refresh && let Some(cached) = scan.as_ref().filter(|scan| scan.is_current()) {
            return Ok(Arc::clone(cached));
        }
        // A failed scan must not leave an older answer behind.
        *scan = None;
        let fresh = Arc::new(discovery::discover(location).map_err(unreadable)?);
        *scan = Some(Arc::clone(&fresh));
        Ok(fresh)
    }

    /// The path of a found repository that `requested` names inside a project,
    /// as the host knows it. Added repositories and worktrees are database rows
    /// and are matched by the caller. Uses the cached scan, which is repeated
    /// only when the project folder changed.
    pub(crate) fn found_repository_path(
        &self,
        project_id: &str,
        project: &ProjectLocation,
        requested: &ProjectLocation,
    ) -> Option<String> {
        if project_id == HOME_PROJECT_ID {
            return None;
        }
        let relative = discovery::relative_to(project, requested.posix_path())?;
        let scan = self.discovery(project_id, project, false).ok()?;
        let windows = matches!(project, ProjectLocation::Windows { .. });
        let found = scan.found.iter().find(|found| {
            matches!(found.probe, Probe::Ready(_))
                && (found.path == relative
                    || windows && found.path.to_lowercase() == relative.to_lowercase())
        })?;
        discovery::stays_inside(project, &found.path).then(|| child_path(project, &found.path))
    }

    fn update(&self, project_id: &str, id: &str, patch: &Value) -> Outcome<ProjectRepositories> {
        let location = self.location(project_id)?;
        let patch = checked_patch(patch)?;
        let known = self.view(project_id, &location, false)?;
        let repository = known
            .repositories
            .iter()
            .find(|repository| repository.id == id)
            .ok_or_else(repository_not_found)?;
        if repository.source == Source::Root && patch.get("hidden") == Some(&json!(true)) {
            return Err(invalid("The project's own repository cannot be hidden."));
        }
        self.db
            .execute_op(
                "patch_project_repository",
                &json!({
                    "projectId": project_id,
                    "repositoryId": id,
                    "source": repository.source.as_str(),
                    "path": if repository.source == Source::Found { id } else { "" },
                    "patch": patch,
                }),
            )
            .map_err(database)?;
        self.changed(project_id, &location)
    }

    fn add(&self, project_id: &str, path: &str) -> Outcome<ProjectRepositories> {
        if project_id == HOME_PROJECT_ID {
            return Err(invalid("Repositories cannot be added to this project."));
        }
        let location = self.location(project_id)?;
        let (path, folder) = checked_repository(&location, path)?;
        let choices = self
            .db
            .project_repository_choices(project_id)
            .map_err(database)?;
        let scan = self.discovery(project_id, &location, true)?;
        let known = collect(&location, &scan, &choices.repositories)?;
        // The same repository through a link, or as another worktree of it,
        // would let two entries fight over one set of branches.
        if known.iter().any(|(_, seen)| {
            seen.as_ref()
                .is_some_and(|seen| seen.common_dir == folder.common_dir)
        }) {
            return Err(CommandError::new(
                409,
                "repository_already_added",
                "This repository is already in the project.",
            ));
        }
        self.db
            .execute_op(
                "add_project_repository",
                &json!({
                    "projectId": project_id,
                    "repositoryId": format!("{ADDED_PREFIX}{}", uuid::Uuid::new_v4()),
                    "path": path,
                }),
            )
            .map_err(database)?;
        self.changed(project_id, &location)
    }

    /// Forgets an added repository. Its folder is not touched.
    fn remove(&self, project_id: &str, id: &str) -> Outcome<ProjectRepositories> {
        let location = self.location(project_id)?;
        if !id.starts_with(ADDED_PREFIX) {
            return Err(invalid(
                "Only a repository that was added can be removed. Hide it instead.",
            ));
        }
        let removed = self
            .db
            .execute_op(
                "remove_project_repository",
                &json!({ "projectId": project_id, "repositoryId": id }),
            )
            .map_err(database)?;
        if removed != true {
            return Err(repository_not_found());
        }
        self.changed(project_id, &location)
    }

    fn changed(
        &self,
        project_id: &str,
        location: &ProjectLocation,
    ) -> Outcome<ProjectRepositories> {
        // The change is saved. A client that misses this reads it on its next
        // list, so a failed notice must not report the change as failed.
        if let Err(error) =
            crate::project_commands::publish_projects_changed(&self.db, &self.events)
        {
            eprintln!("[repositories] change notice failed: {error}");
        }
        self.view(project_id, location, false)
    }
}

/// Checks a folder that the user wants to use as a repository of a project.
fn checked_repository(location: &ProjectLocation, path: &str) -> Outcome<(String, GitFolder)> {
    let path = own_path(location, path)?;
    let probed = discovery::probe_folders(location, std::slice::from_ref(&path))
        .map_err(unreadable)?
        .pop();
    let folder = match probed {
        Some(Probe::Ready(folder)) => folder,
        Some(Probe::Empty) => {
            return Err(CommandError::new(
                400,
                "not_a_repository",
                "This folder is not a Git repository. Pick the top folder of one.",
            ));
        }
        _ => {
            return Err(CommandError::new(
                400,
                "repository_path_missing",
                "This folder does not exist.",
            ));
        }
    };
    let inside = exec_git_accepted(
        &location.with_worktree_path(&path),
        &["rev-parse", "--is-inside-work-tree"],
        &[],
    )
    .map_err(|error| CommandError::new(400, "not_a_repository", error))?;
    if inside.trim() != "true" {
        return Err(CommandError::new(
            400,
            "not_a_repository",
            "This Git repository has no working folder.",
        ));
    }
    Ok((path, folder))
}

/// The rows of a project's thread folder, in any state. Git and clients may
/// name the folder by another path than the rows, for example through a link.
pub(crate) fn thread_folder_rows(
    db: &EmbeddedDb,
    project_id: &str,
    location: &ProjectLocation,
    path: &str,
) -> Result<Vec<WorktreeRepositoryRow>, OpError> {
    let mut rows = db.worktree_repositories(None, Some(project_id))?;
    if !rows.is_empty() {
        let wanted = comparable_worktree_path(location, path);
        rows.retain(|row| comparable_worktree_path(location, &row.worktree_path) == wanted);
    }
    Ok(rows)
}

pub(crate) fn parse_location(location: &Value) -> Option<ProjectLocation> {
    serde_json::from_value(location.clone()).ok()
}

/// Joins discovery with the stored rows: the root, then found repositories by
/// path, then added ones in the order they were added. Rows of found
/// repositories that are gone stay stored, so a restored folder keeps its
/// settings.
fn collect(
    location: &ProjectLocation,
    scan: &Discovery,
    rows: &[ProjectRepositoryRow],
) -> Outcome<Vec<Entry>> {
    let stored: HashMap<&str, &ProjectRepositoryRow> = rows
        .iter()
        .map(|row| (row.repository_id.as_str(), row))
        .collect();
    let mut entries: Vec<Entry> = Vec::new();
    // A folder inside a larger repository works as a plain project today and
    // keeps doing so until it holds repositories of its own.
    // A folder that Poracode made for a project is never part of a repository,
    // even if the user keeps the whole home folder in one.
    let root = scan.root.as_ref().or(scan
        .outer
        .as_ref()
        .filter(|_| scan.found.is_empty() && !worktree_set::is_own_project_folder(location)));
    if let Some(folder) = root {
        entries.push((
            repository(ROOT_REPOSITORY_ID, location.clone(), Source::Root),
            Some(folder.clone()),
        ));
    }
    for found in &scan.found {
        let place = location.with_worktree_path(&child_path(location, &found.path));
        let mut entry = repository(&found.path, place, Source::Found);
        entry.submodule = found.submodule;
        let folder = match &found.probe {
            Probe::Ready(folder) => Some(folder.clone()),
            Probe::Empty => {
                entry.state = State::NotDownloaded;
                None
            }
            Probe::Missing | Probe::Outside => {
                entry.state = State::Missing;
                None
            }
        };
        entries.push((entry, folder));
    }
    let added: Vec<&ProjectRepositoryRow> =
        rows.iter().filter(|row| row.source == "added").collect();
    let paths: Vec<String> = added.iter().map(|row| row.path.clone()).collect();
    let probes = discovery::probe_folders(location, &paths).map_err(unreadable)?;
    for (row, probe) in added.into_iter().zip(probes) {
        let place = location.with_worktree_path(&row.path);
        let mut entry = repository(&row.repository_id, place, Source::Added);
        let folder = match probe {
            Probe::Ready(folder) => Some(folder),
            _ => {
                entry.state = State::Missing;
                None
            }
        };
        entries.push((entry, folder));
    }

    let mut names: BTreeMap<String, usize> = BTreeMap::new();
    for (entry, _) in &entries {
        *names.entry(entry.name.to_lowercase()).or_default() += 1;
    }
    for (entry, _) in &mut entries {
        // Two folders of one name are told apart by their path.
        if entry.source == Source::Found && names[&entry.name.to_lowercase()] > 1 {
            entry.name.clone_from(&entry.id);
        }
        if let Some(row) = stored.get(entry.id.as_str()) {
            entry.description.clone_from(&row.description);
            entry.base_branch.clone_from(&row.base_branch);
            entry.hidden = row.hidden && entry.source != Source::Root;
            entry.setup_script.clone_from(&row.setup_script);
            entry.copy_patterns.clone_from(&row.copy_patterns);
        }
    }
    Ok(entries)
}

fn repository(id: &str, location: ProjectLocation, source: Source) -> ProjectRepository {
    ProjectRepository {
        id: id.to_owned(),
        name: location.project_name(),
        location,
        source,
        submodule: false,
        state: State::Ready,
        current_branch: None,
        description: None,
        base_branch: None,
        hidden: false,
        setup_script: None,
        copy_patterns: None,
    }
}

fn read_branches(location: &ProjectLocation, entries: &mut [Entry]) -> Result<(), String> {
    for (entry, folder) in entries {
        if let Some(folder) = folder {
            entry.current_branch = discovery::current_branch(location, folder)?;
        }
    }
    Ok(())
}

fn layout(repositories: &[ProjectRepository]) -> Layout {
    let has = |source: Source| {
        repositories
            .iter()
            .any(|entry| entry.source == source && !entry.hidden)
    };
    let has_root = has(Source::Root);
    if has_root && (has(Source::Found) || has(Source::Added)) {
        Layout::Superproject
    } else if has_root {
        Layout::Single
    } else if repositories
        .iter()
        .any(|entry| entry.source == Source::Found)
    {
        // Even with all of them hidden there is no repository at the folder.
        Layout::Folder
    } else if repositories.is_empty() {
        Layout::Single
    } else {
        Layout::Separate
    }
}

/// The absolute path, in the project's own form, of a path relative to it.
fn child_path(location: &ProjectLocation, relative: &str) -> String {
    let root = location.posix_path();
    if matches!(location, ProjectLocation::Windows { .. }) {
        let root = root.trim_end_matches(['/', '\\']);
        format!(r"{root}\{}", relative.replace('/', r"\"))
    } else {
        format!("{}/{relative}", root.trim_end_matches('/'))
    }
}

/// Reads a path the user gave in the form this project's system uses.
fn own_path(location: &ProjectLocation, path: &str) -> Outcome<String> {
    let other_system = || invalid("The folder must be on the same system as the project.");
    let path = match (location, parse_wsl_unc_path(path)) {
        (ProjectLocation::Wsl { distro, .. }, Some((other, linux))) => {
            if !other.eq_ignore_ascii_case(distro) {
                return Err(other_system());
            }
            linux
        }
        (_, Some(_)) => return Err(other_system()),
        (_, None) => path.to_owned(),
    };
    if path.len() > 4096 || !discovery::is_plain_absolute(location, &path) {
        return Err(CommandError::new(
            400,
            "invalid_repository_path",
            "Use an absolute folder path without \"..\" segments.",
        ));
    }
    let trimmed = match location {
        ProjectLocation::Windows { .. } => path.trim_end_matches(['/', '\\']),
        _ => path.trim_end_matches('/'),
    };
    if trimmed.is_empty() || trimmed.ends_with(':') {
        return Err(invalid("A whole drive cannot be added."));
    }
    Ok(trimmed.to_owned())
}

/// Checks a settings patch. Blank text clears a setting.
fn checked_patch(patch: &Value) -> Outcome<Map<String, Value>> {
    let patch = patch
        .as_object()
        .filter(|patch| !patch.is_empty())
        .ok_or_else(|| invalid("patch is required."))?;
    if json!(patch).to_string().len() > MAX_SETTING_BYTES {
        return Err(invalid("The repository settings are too long."));
    }
    let mut checked = Map::new();
    for (key, value) in patch {
        let valid = match (key.as_str(), value) {
            ("hidden", Value::Bool(_)) => true,
            ("hidden", _) => false,
            (_, Value::Null) => true,
            ("description" | "setupScript", Value::String(text)) => !text.contains('\0'),
            // Reaches Git as an argument.
            ("baseBranch", Value::String(branch)) => {
                !branch.starts_with('-') && !branch.contains(char::is_control)
            }
            ("copyPatterns", Value::Array(patterns)) => patterns.iter().all(|pattern| {
                pattern
                    .as_str()
                    .is_some_and(|pattern| !pattern.trim().is_empty() && !pattern.contains('\0'))
            }),
            _ => false,
        };
        if !valid {
            return Err(invalid(format!("{key} is not a valid repository setting.")));
        }
        let blank = value.as_str().is_some_and(|text| text.trim().is_empty());
        checked.insert(key.clone(), if blank { Value::Null } else { value.clone() });
    }
    Ok(checked)
}

fn text<'v>(payload: &'v Value, key: &str) -> Outcome<&'v str> {
    payload[key]
        .as_str()
        .ok_or_else(|| invalid(format!("{key} is required.")))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn invalid(message: impl Into<String>) -> CommandError {
    CommandError::new(400, "invalid_repository", message)
}

fn repository_not_found() -> CommandError {
    CommandError::new(
        404,
        "repository_not_found",
        "This repository is not in the project.",
    )
}

/// The last choice without the repositories that are gone. `None` when that
/// leaves none of the others it named: the root alone would read as a choice
/// that the user never made.
fn still_usable(ids: Vec<String>, repositories: &[ProjectRepository]) -> Option<Vec<String>> {
    let named_others = ids.iter().any(|id| id != ROOT_REPOSITORY_ID);
    let known = |id: &str| repositories.iter().find(|known| known.id == id);
    let left: Vec<String> = ids.into_iter().filter(|id| known(id).is_some()).collect();
    let others_left = left
        .iter()
        .filter(|id| *id != ROOT_REPOSITORY_ID)
        .any(|id| known(id).is_some_and(|entry| !entry.hidden));
    (!left.is_empty() && (others_left || !named_others)).then_some(left)
}

fn unreadable(message: String) -> CommandError {
    CommandError::new(502, "repository_scan_failed", message)
}

fn database(error: OpError) -> CommandError {
    let status = match error.code.as_str() {
        "repository_already_added" => 409,
        "project_not_found" | "repository_not_found" => 404,
        _ => return CommandError::database(error.message),
    };
    CommandError::new(status, &error.code, error.message)
}

#[cfg(test)]
pub(crate) mod tests;
