//! File checkpoints of threads that work in several repositories.
//!
//! The checkpoint procedures and their payloads are those of one repository.
//! This module runs them in every repository of the thread and leaves a thread
//! with one repository to the engine in `git_workspace/checkpoints.rs`.
//!
//! `checkpoint_repositories` holds one row per repository: HEAD, and a snapshot
//! ref when there was something to save. During a restore the row also names
//! what to put back if it fails. The `checkpoint_revert_operations` journal
//! decides whether a rewind happens. These rows only make its file step whole:
//! a step that did not finish is undone, at startup if the host stopped, and
//! the journal can then run it again from the beginning.

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;
use std::time::Duration;

use poracode_hostdb_writer::writer::repositories::{CheckpointRefCleanup, CheckpointRepositoryRow};

use super::*;
use crate::native_supervisor::git_workspace::{
    EMPTY_TREE_OID, GitExecOptions, GitWorkspaceService, REWIND_REF_ROOT, checkpoint_ref_name,
    exclude_pathspec, exec_git_opts, unfinished_operation,
};

const GIT_TIMEOUT: Duration = Duration::from_secs(60);
/// Windows allows about 32,000 characters for a whole command line.
const MAX_EXCLUDE_ARGUMENTS: usize = 16_000;
pub(crate) const BLOCKED: &str = "checkpoint_repository_blocked";

pub(crate) struct CheckpointSet {
    db: Arc<EmbeddedDb>,
    repositories: Arc<Repositories>,
    git: Arc<GitWorkspaceService>,
    /// One restore, or recovery of one, at a time.
    restoring: Mutex<()>,
    cleanup: Mutex<Option<JoinHandle<()>>>,
    cleanup_again: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
}

/// What `git status` says about one repository.
struct WorkState {
    /// `None` before the first commit.
    head: Option<String>,
    changes: usize,
    unmerged: bool,
}

impl WorkState {
    fn dirty(&self) -> bool {
        self.changes > 0
    }
}

/// One repository of a restore that has something to change.
struct Step {
    row: CheckpointRepositoryRow,
    name: String,
    location: ProjectLocation,
    exclude: Vec<String>,
    target: String,
    /// The commit to go back to on failure if there is nothing to save.
    clean_at: Option<String>,
}

fn blocked(name: &str, reason: &str) -> CommandError {
    CommandError::new(
        409,
        BLOCKED,
        format!("Nothing was restored. {name}: {reason}"),
    )
}

/// Says in one sentence what happened. Git's text goes to the log.
fn git_failed(name: &str, what: &str, error: impl std::fmt::Display) -> CommandError {
    eprintln!("[checkpoints] {name}: {what}: {error}");
    CommandError::new(502, "checkpoint_failed", format!("{name}: {what}."))
}

fn git(location: &ProjectLocation, args: &[&str]) -> Result<String, String> {
    let options = GitExecOptions {
        timeout: GIT_TIMEOUT,
        ..GitExecOptions::default()
    };
    exec_git_opts(location, args, &options)
}

/// Reads HEAD and whether anything differs from it, in one Git process.
fn inspect(location: &ProjectLocation, exclude: &[String]) -> Result<WorkState, String> {
    let mut args = vec![
        "status",
        "--porcelain=v2",
        "--branch",
        "--no-ahead-behind",
        "--untracked-files=normal",
        // Edits inside a submodule are saved in its own repository.
        "--ignore-submodules=dirty",
        "--",
        ".",
    ];
    let exclude: Vec<String> = exclude.iter().map(|path| exclude_pathspec(path)).collect();
    // Without the list the nested repositories show up as untracked. That
    // costs a snapshot that was not needed and is never wrong.
    if exclude.iter().map(String::len).sum::<usize>() < MAX_EXCLUDE_ARGUMENTS {
        args.extend(exclude.iter().map(String::as_str));
    }
    let output = git(location, &args)?;
    let mut state = WorkState {
        head: None,
        changes: 0,
        unmerged: false,
    };
    for line in output.lines() {
        if let Some(oid) = line.strip_prefix("# branch.oid ") {
            state.head = (oid != "(initial)").then(|| oid.to_owned());
        } else if !line.starts_with('#') {
            state.changes += 1;
            state.unmerged |= line.starts_with("u ");
        }
    }
    Ok(state)
}

/// The revision a row stands for.
fn revision(row: &CheckpointRepositoryRow) -> &str {
    row.snapshot_commit
        .as_deref()
        .or(row.head_commit.as_deref())
        .unwrap_or(EMPTY_TREE_OID)
}

/// The system a location belongs to, as rows store it.
pub(super) fn place_of(location: &ProjectLocation) -> (String, Option<String>) {
    match location {
        ProjectLocation::Posix { .. } => ("posix".to_owned(), None),
        ProjectLocation::Windows { .. } => ("windows".to_owned(), None),
        ProjectLocation::Wsl { distro, .. } => ("wsl".to_owned(), Some(distro.clone())),
    }
}

pub(super) fn stored_location(
    kind: &str,
    distro: Option<&str>,
    path: &str,
) -> Option<ProjectLocation> {
    let seed = match kind {
        "wsl" => json!({ "kind": kind, "distro": distro?, "linuxPath": path, "uncPath": "" }),
        _ => json!({ "kind": kind, "path": path }),
    };
    Some(parse_location(&seed)?.with_worktree_path(path))
}

fn row_location(row: &CheckpointRepositoryRow) -> Outcome<ProjectLocation> {
    stored_location(
        &row.location_kind,
        row.location_distro.as_deref(),
        &row.checkout_path,
    )
    .ok_or_else(|| CommandError::database("A checkpoint has no usable location."))
}

impl CheckpointSet {
    pub(crate) fn new(
        db: Arc<EmbeddedDb>,
        repositories: Arc<Repositories>,
        git: Arc<GitWorkspaceService>,
    ) -> Self {
        Self {
            db,
            repositories,
            git,
            restoring: Mutex::default(),
            cleanup: Mutex::default(),
            cleanup_again: Arc::default(),
            stopped: Arc::default(),
        }
    }

    pub(crate) fn handles_method(&self, method: &str) -> bool {
        matches!(
            method,
            "createFileCheckpoint"
                | "finalizeFileCheckpoint"
                | "listFileCheckpoints"
                | "restoreFileCheckpoint"
        )
    }

    /// Runs one of the procedures above for a thread with several
    /// repositories. `None` leaves it to the engine for one repository.
    pub(crate) fn run(&self, method: &str, payload: &Value) -> Option<Outcome<Value>> {
        if !self.handles_method(method) {
            return None;
        }
        let thread = payload["threadId"].as_str().unwrap_or_default();
        let folder = parse_location(&payload["projectLocation"])?;
        let checkouts = match self.thread_checkouts(thread, &folder) {
            Ok(checkouts) => checkouts?,
            Err(error) => return Some(Err(error)),
        };
        let item = || text(payload, "checkpointItemId");
        match method {
            "listFileCheckpoints" => self.list(thread, payload, &checkouts).transpose(),
            "restoreFileCheckpoint" => match item() {
                Ok(item) => self.restore(thread, item, &checkouts).transpose(),
                Err(error) => Some(Err(error)),
            },
            "createFileCheckpoint" if checkouts.is_single() => None,
            "createFileCheckpoint" => {
                Some(item().and_then(|item| self.capture(thread, item, None, &checkouts)))
            }
            _ => Some(item().and_then(|item| {
                let base = text(payload, "baseCheckpointItemId")?;
                // A turn that began with several repositories ends with rows
                // too, even if the user removed the others meanwhile.
                if checkouts.is_single()
                    && self
                        .db
                        .checkpoint_repositories(thread, Some(base))
                        .map_err(database)?
                        .is_empty()
                {
                    return Ok(None);
                }
                self.capture(thread, item, Some(base), &checkouts).map(Some)
            }))
            .and_then(Outcome::transpose),
        }
    }

    /// `None` for a thread this host does not store.
    fn thread_checkouts(
        &self,
        thread: &str,
        folder: &ProjectLocation,
    ) -> Outcome<Option<Checkouts>> {
        let row = self
            .db
            .execute_op("read_thread", &json!({ "id": thread }))
            .map_err(database)?;
        let Some(project) = row["projectId"].as_str() else {
            return Ok(None);
        };
        self.repositories.checkouts_at(project, folder).map(Some)
    }

    /// The repositories of the checkout at `folder` for app controls, with their
    /// uncommitted `changes`. One repository costs no Git command here.
    pub(crate) fn describe(&self, project: &str, folder: &Value, changes: bool) -> Outcome<Value> {
        let folder = parse_location(folder)
            .ok_or_else(|| CommandError::new(400, "invalid_location", "Invalid location."))?;
        let checkouts = self.repositories.checkouts_at(project, &folder)?;
        let count = changes && !checkouts.is_single();
        let mut found = for_each_repository(&checkouts.list, |checkout| {
            let mut entry = json!({
                "repository": checkout.repository_id,
                "name": checkout.name,
                "location": checkout.location,
                "submodule": checkout.submodule,
                "branch": checkout.branch,
            });
            if count {
                match inspect(&checkout.location, &checkouts.nested_in(checkout)) {
                    Ok(state) => entry["changedFiles"] = json!(state.changes),
                    Err(error) => entry["error"] = json!(error),
                }
            }
            entry
        });
        found.extend(checkouts.unavailable.iter().map(|(id, name)| {
            json!({ "repository": id, "name": name, "error": "The repository is not available." })
        }));
        Ok(json!({ "repositories": found }))
    }

    // -- Capture ------------------------------------------------------------

    /// Records every repository, with a snapshot only where something is not
    /// committed. With `base` it also records what the turn since then changed.
    fn capture(
        &self,
        thread: &str,
        item: &str,
        base: Option<&str>,
        checkouts: &Checkouts,
    ) -> Outcome<Value> {
        let base_revisions = match base {
            Some(base) => self.base_revisions(thread, base, checkouts)?,
            None => HashMap::new(),
        };
        let before = self
            .db
            .checkpoint_repositories(thread, Some(item))
            .map_err(database)?;
        let captured_at = crate::auth::iso(crate::auth::now_ms());
        let captured: Outcome<Vec<CheckpointRepositoryRow>> =
            for_each_repository(&checkouts.list, |checkout| {
                // A repository that joined after the turn began has no base.
                let since = base_revisions
                    .get(&checkout.repository_id)
                    .map(String::as_str);
                let row = new_row(thread, item, base, &captured_at, checkout);
                self.capture_one(row, checkout, checkouts, since)
                    .map_err(|error| {
                        git_failed(&checkout.name, "its files could not be saved", error)
                    })
            })
            .into_iter()
            .collect();
        let saved = captured.and_then(|rows| {
            self.db
                .save_checkpoint_repositories(&rows)
                .map_err(database)?;
            Ok(rows)
        });
        let rows = match saved {
            Ok(rows) => rows,
            Err(error) => {
                // Half a checkpoint could not be told from a whole one.
                let _ = self.db.delete_checkpoint_repositories(thread, Some(item));
                for_each_repository(&checkouts.list, |checkout| {
                    let saved = checkpoint_ref_name(thread, item);
                    let _ = git(&checkout.location, &["update-ref", "-d", &saved]);
                });
                return Err(error);
            }
        };
        for old in &before {
            let now = rows
                .iter()
                .find(|row| row.repository_id == old.repository_id);
            if let (Some(unused), Some(now)) = (&old.snapshot_ref, now)
                && now.snapshot_ref.is_none()
            {
                let _ = git(&row_location(now)?, &["update-ref", "-d", unused]);
            }
        }

        // The same choice as `read_checkpoint_turns` makes.
        let commit = rows
            .iter()
            .max_by_key(|row| (row.repository_id == ROOT_REPOSITORY_ID, revision(row)))
            .map_or(EMPTY_TREE_OID, revision);
        let mut checkpoint = record(thread, item, commit, &captured_at);
        if let Some(base) = base {
            let changed = rows
                .iter()
                .filter_map(|row| Some((row.repository_id.as_str(), row.changed_files.as_ref()?)));
            let mut saved: Vec<&String> = base_revisions.keys().collect();
            saved.sort_unstable();
            add_turn(&mut checkpoint, thread, base, &json!(saved), changed);
        }
        Ok(json!({ "checkpoint": checkpoint }))
    }

    /// The revision every repository had at the checkpoint a turn started from.
    fn base_revisions(
        &self,
        thread: &str,
        base: &str,
        checkouts: &Checkouts,
    ) -> Outcome<HashMap<String, String>> {
        let rows = self
            .db
            .checkpoint_repositories(thread, Some(base))
            .map_err(database)?;
        if !rows.is_empty() {
            return Ok(rows
                .into_iter()
                .map(|row| (row.repository_id.clone(), revision(&row).to_owned()))
                .collect());
        }
        // Taken before the project had other repositories, or by an older host.
        let missing = || {
            CommandError::new(
                404,
                "checkpoint_not_found",
                format!("No file checkpoint exists for item {base}."),
            )
        };
        let root = checkouts.get(ROOT_REPOSITORY_ID).ok_or_else(missing)?;
        let saved = self
            .git
            .read_checkpoint_for_item(&root.location, thread, base)
            .map_err(|_| missing())?;
        Ok(HashMap::from([(root.repository_id.clone(), saved.commit)]))
    }

    fn capture_one(
        &self,
        mut row: CheckpointRepositoryRow,
        checkout: &Checkout,
        checkouts: &Checkouts,
        since: Option<&str>,
    ) -> Result<CheckpointRepositoryRow, String> {
        let location = &checkout.location;
        let exclude = &checkouts.nested_in(checkout);
        let state = inspect(location, exclude)?;
        let dirty = state.dirty();
        row.head_commit = state.head;
        if dirty {
            let snapshot = checkpoint_ref_name(&row.thread_id, &row.checkpoint_item_id);
            let commit = self.git.write_repository_snapshot(
                location,
                &snapshot,
                &row.thread_id,
                &row.checkpoint_item_id,
                &row.captured_at,
                exclude,
            )?;
            row.snapshot_ref = Some(snapshot);
            row.snapshot_commit = Some(commit);
        }
        if let Some(since) = since.filter(|since| *since != revision(&row)) {
            let mut changed = self
                .git
                .changed_files_between(location, since, revision(&row))?;
            // An older snapshot can hold a nested repository as a commit.
            changed.retain(|file| !exclude.contains(&file.path));
            if !changed.is_empty() {
                row.changed_files =
                    Some(serde_json::to_value(changed).map_err(|error| error.to_string())?);
            }
        }
        Ok(row)
    }

    // -- List ---------------------------------------------------------------

    fn list(&self, thread: &str, payload: &Value, checkouts: &Checkouts) -> Outcome<Option<Value>> {
        let known = self.db.checkpoint_turns(thread).map_err(database)?;
        if known.is_empty() && checkouts.is_single() {
            return Ok(None);
        }
        // Checkpoints from before the project had other repositories.
        let mut listed = match self.git.dispatch("listFileCheckpoints", payload) {
            Ok(listed) => listed,
            Err(error) if checkouts.get(ROOT_REPOSITORY_ID).is_some() => {
                return Err(git_failed(
                    "The project folder",
                    "its checkpoints could not be read",
                    error,
                ));
            }
            Err(_) => json!({ "checkpoints": [], "turns": [] }),
        };
        for kind in ["checkpoints", "turns"] {
            if let Some(older) = listed[kind].as_array_mut() {
                older.retain(|entry| {
                    known
                        .iter()
                        .all(|turn| entry["checkpointItemId"] != turn.checkpoint_item_id.as_str())
                });
                if kind == "turns" {
                    for turn in older {
                        turn["baseRepositoryIds"] = json!([ROOT_REPOSITORY_ID]);
                    }
                }
            }
        }
        for turn in &known {
            let commit = turn.commit.as_deref().unwrap_or(EMPTY_TREE_OID);
            let mut entry = record(thread, &turn.checkpoint_item_id, commit, &turn.captured_at);
            if let Some(list) = listed["checkpoints"].as_array_mut() {
                list.push(entry.clone());
            }
            if let (Some(base), Some(list)) = (&turn.base_item_id, listed["turns"].as_array_mut()) {
                let changed = turn.changed.iter().map(|(id, files)| (id.as_str(), files));
                let saved = known
                    .iter()
                    .find(|turn| turn.checkpoint_item_id == *base)
                    .map_or_else(
                        || json!([ROOT_REPOSITORY_ID]),
                        |turn| json!(turn.repositories),
                    );
                add_turn(&mut entry, thread, base, &saved, changed);
                list.push(entry);
            }
        }
        Ok(Some(listed))
    }

    // -- Restore ------------------------------------------------------------

    /// Whether a rewind to `item` can put the files back, asked before the
    /// conversation is changed.
    pub(crate) fn check_restore(&self, thread: &str, item: &str, folder: &Value) -> Outcome<()> {
        let Some(folder) = parse_location(folder) else {
            return Ok(());
        };
        let Some(checkouts) = self.thread_checkouts(thread, &folder)? else {
            return Ok(());
        };
        let _restoring = lock(&self.restoring);
        self.undo_unfinished(Some(thread))?;
        self.plan(thread, item, &checkouts).map(drop)
    }

    /// `Ok(None)` for a checkpoint that has no rows: it covers one repository.
    fn restore(&self, thread: &str, item: &str, checkouts: &Checkouts) -> Outcome<Option<Value>> {
        let _restoring = lock(&self.restoring);
        self.undo_unfinished(Some(thread))?;
        let Some(steps) = self.plan(thread, item, checkouts)? else {
            return Ok(None);
        };
        if steps.is_empty() {
            return Ok(Some(Value::Null));
        }
        let saved = self.save_before(&steps)?;
        let work: Vec<_> = saved.into_iter().zip(&steps).collect();
        let failed = AtomicBool::new(false);
        let restored = for_each_repository(&work, |(row, step)| {
            let mut row = row.clone();
            if failed.load(Ordering::Acquire) {
                return (row, Ok(()));
            }
            let outcome = self.set_phase(&mut row, "restoring").and_then(|()| {
                self.git
                    .restore_files(&step.location, &step.target)
                    .map_err(|error| {
                        git_failed(&step.name, "its files could not be put back", error)
                    })?;
                self.set_phase(&mut row, "restored")
            });
            if outcome.is_err() {
                failed.store(true, Ordering::Release);
            }
            (row, outcome)
        });
        drop(work);
        let (rows, outcomes): (Vec<_>, Vec<Outcome<()>>) = restored.into_iter().unzip();
        let outcome: Outcome<()> = outcomes.into_iter().collect();
        let outcome = outcome.and_then(|()| self.settle(&rows));
        let Err(error) = outcome else {
            return Ok(Some(Value::Null));
        };
        let undo: Vec<_> = rows
            .into_iter()
            .zip(steps.into_iter().map(|step| step.exclude))
            .collect();
        Err(match self.undo(undo, false) {
            Ok(()) => CommandError::new(
                500,
                "checkpoint_repository_restore_failed",
                format!("Nothing was restored. {}", error.message),
            ),
            Err(undo) => CommandError::new(
                500,
                "checkpoint_repository_restore_failed",
                format!(
                    "The files could not be restored ({}) and not all of them could be put back ({}). They are saved and will be put back when Poracode starts again.",
                    error.message, undo.message
                ),
            ),
        })
    }

    /// Looks at every repository of a checkpoint without changing any.
    fn plan(&self, thread: &str, item: &str, checkouts: &Checkouts) -> Outcome<Option<Vec<Step>>> {
        let rows = self
            .db
            .checkpoint_repositories(thread, Some(item))
            .map_err(database)?;
        if rows.is_empty() {
            return Ok(None);
        }
        let mut targets = Vec::new();
        for row in rows {
            let id = &row.repository_id;
            if let Some(checkout) = checkouts.get(id) {
                targets.push((row, checkout));
            } else if let Some((_, name)) =
                checkouts.unavailable.iter().find(|(seen, _)| seen == id)
            {
                return Err(blocked(name, "its folder is missing."));
            } else if !checkouts.hidden.contains(id) && !id.starts_with(ADDED_PREFIX) {
                let name = if id.is_empty() {
                    "The project folder"
                } else {
                    id
                };
                return Err(blocked(name, "it is no longer in the project."));
            }
        }
        let steps = for_each_repository(&targets, |(row, checkout)| {
            plan_one(row, checkout, checkouts.nested_in(checkout))
        });
        let steps: Outcome<Vec<Option<Step>>> = steps.into_iter().collect();
        Ok(Some(steps?.into_iter().flatten().collect()))
    }

    /// Saves what the restore will replace. Nothing is changed on failure.
    fn save_before(&self, steps: &[Step]) -> Outcome<Vec<CheckpointRepositoryRow>> {
        let saved: Outcome<Vec<CheckpointRepositoryRow>> = for_each_repository(steps, |step| {
            let saved = match &step.clean_at {
                Some(commit) => commit.clone(),
                None => self
                    .git
                    .save_before_restore(&step.location, &step.row.thread_id, &step.exclude)
                    .map_err(|error| {
                        eprintln!("[checkpoints] {}: not saved: {error}", step.name);
                        blocked(&step.name, "its current files could not be saved.")
                    })?,
            };
            Ok(CheckpointRepositoryRow {
                safety_snapshot_ref: Some(saved),
                restore_phase: "prepared".to_owned(),
                ..step.row.clone()
            })
        })
        .into_iter()
        .collect();
        saved
            .and_then(|rows| {
                self.db
                    .save_checkpoint_repositories(&rows)
                    .map_err(database)?;
                Ok(rows)
            })
            .inspect_err(|_| {
                for step in steps.iter().filter(|step| step.clean_at.is_none()) {
                    self.git
                        .drop_saved_restore(&step.location, &step.row.thread_id);
                }
            })
    }

    fn set_phase(&self, row: &mut CheckpointRepositoryRow, phase: &str) -> Outcome<()> {
        self.db
            .set_checkpoint_repository_phase(
                &row.thread_id,
                &row.checkpoint_item_id,
                Some(&row.repository_id),
                phase,
                None,
            )
            .map_err(database)?;
        phase.clone_into(&mut row.restore_phase);
        Ok(())
    }

    /// The restore, or its reversal, is complete in every repository.
    fn settle(&self, rows: &[CheckpointRepositoryRow]) -> Outcome<()> {
        let Some(first) = rows.first() else {
            return Ok(());
        };
        self.db
            .settle_checkpoint_repositories(&first.thread_id, &first.checkpoint_item_id)
            .map_err(database)?;
        for row in rows.iter().filter(|row| {
            row.safety_snapshot_ref
                .as_ref()
                .is_some_and(|saved| saved.starts_with("refs/"))
        }) {
            self.git
                .drop_saved_restore(&row_location(row)?, &row.thread_id);
        }
        Ok(())
    }

    /// Puts back every repository the restore had started on.
    ///
    /// `late` is for a rollback long after the restore: the files may have been
    /// edited since, so those edits are saved first.
    fn undo(&self, rows: Vec<(CheckpointRepositoryRow, Vec<String>)>, late: bool) -> Outcome<()> {
        let mut outcome = Ok(());
        let mut settled = Vec::new();
        for (mut row, exclude) in rows {
            if row.restore_phase != "prepared"
                && let Some(saved) = row.safety_snapshot_ref.clone()
            {
                let undone = self
                    .set_phase(&mut row, "rolling_back")
                    .and_then(|()| row_location(&row))
                    .and_then(|location| {
                        let failed = |error| {
                            git_failed(
                                &location.project_name(),
                                "its files could not be put back",
                                error,
                            )
                        };
                        if late
                            && let Some(kept) = self
                                .git
                                .keep_later_edits(
                                    &location,
                                    &row.thread_id,
                                    &saved,
                                    revision(&row),
                                    &exclude,
                                )
                                .map_err(failed)?
                        {
                            eprintln!(
                                "[checkpoints] files edited after a stopped restore are kept in {kept}"
                            );
                        }
                        self.git
                            .undo_restore(&location, &row.thread_id, &saved, &exclude)
                            .map_err(failed)
                    });
                outcome = outcome.and(undone);
            }
            settled.push(row);
        }
        outcome?;
        self.settle(&settled)
    }

    /// Reverses restores that a stopped host left in the middle.
    fn undo_unfinished(&self, thread: Option<&str>) -> Outcome<()> {
        let mut rows = self
            .db
            .unsettled_checkpoint_repositories()
            .map_err(database)?;
        rows.retain(|row| thread.is_none_or(|thread| row.thread_id == thread));
        let mut restores: BTreeMap<(String, String), Vec<CheckpointRepositoryRow>> =
            BTreeMap::new();
        for row in rows {
            let key = (row.thread_id.clone(), row.checkpoint_item_id.clone());
            restores.entry(key).or_default().push(row);
        }
        let mut outcome = Ok(());
        for ((thread, item), rows) in restores {
            // A nested repository that needed no restore has no unfinished row.
            let saved = self
                .db
                .checkpoint_repositories(&thread, Some(&item))
                .map_err(database)?;
            let made = self
                .db
                .worktree_repositories(None, None)
                .map_err(database)?;
            let paths: Vec<String> = saved
                .into_iter()
                .map(|row| row.checkout_path)
                .chain(made.into_iter().map(|row| row.checkout_path))
                .collect();
            let rows = rows
                .into_iter()
                .map(|row| {
                    let location = row_location(&row)?;
                    let inside: BTreeSet<String> = paths
                        .iter()
                        .filter_map(|path| discovery::relative_to(&location, path))
                        .filter(|path| !path.is_empty())
                        .collect();
                    let inside = inside.into_iter().collect();
                    Ok((row, inside))
                })
                .collect::<Outcome<Vec<_>>>();
            outcome = outcome.and(rows.and_then(|rows| self.undo(rows, true)));
        }
        outcome
    }

    /// Called once at startup, before any thread can run.
    pub(crate) fn recover(&self) {
        let restoring = lock(&self.restoring);
        if let Err(error) = self.undo_unfinished(None) {
            eprintln!(
                "[checkpoints] an unfinished restore could not be undone: {}",
                error.message
            );
        }
        drop(restoring);
        self.clean_up_soon();
    }

    // -- Cleanup ------------------------------------------------------------

    /// Removes the snapshot refs of deleted checkpoints in the background.
    pub(crate) fn clean_up_soon(&self) {
        if self.stopped.load(Ordering::Acquire) {
            return;
        }
        let mut worker = lock(&self.cleanup);
        self.cleanup_again.store(true, Ordering::Release);
        if worker.as_ref().is_some_and(|worker| !worker.is_finished()) {
            return;
        }
        let again = Arc::clone(&self.cleanup_again);
        let stopped = Arc::clone(&self.stopped);
        let db = Arc::clone(&self.db);
        *worker = std::thread::Builder::new()
            .name("poracode-checkpoint-cleanup".into())
            .spawn(move || {
                while again.swap(false, Ordering::AcqRel) {
                    if let Err(error) = clean_up(&db, &stopped) {
                        eprintln!("[checkpoints] snapshot cleanup failed: {error}");
                    }
                }
            })
            .ok();
    }

    pub(crate) fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        if let Some(worker) = lock(&self.cleanup).take() {
            let _ = worker.join();
        }
    }
}

/// Removes queued refs repository by repository. One that cannot be reached
/// now stays queued for the next run.
fn clean_up(db: &EmbeddedDb, stopped: &AtomicBool) -> Result<(), String> {
    loop {
        let mut groups: BTreeMap<(String, String), Vec<CheckpointRefCleanup>> = BTreeMap::new();
        for entry in db.checkpoint_ref_cleanup().map_err(|error| error.message)? {
            let key = (entry.location_distro.clone(), entry.git_dir.clone());
            groups.entry(key).or_default().push(entry);
        }
        if groups.is_empty() {
            return Ok(());
        }
        let mut progress = false;
        let mut failure = None;
        for ((distro, git_dir), refs) in groups {
            if stopped.load(Ordering::Acquire) {
                return Ok(());
            }
            let Some(location) = refs
                .first()
                .and_then(|entry| stored_location(&entry.location_kind, Some(&distro), &git_dir))
            else {
                continue;
            };
            // With the repository its refs are gone too.
            if location.host_path(&git_dir).is_dir()
                && let Err(error) = delete_refs(&location, &refs, stopped)
            {
                failure = Some(format!("{git_dir}: {error}"));
                continue;
            }
            db.finish_checkpoint_ref_cleanup(&refs)
                .map_err(|error| error.message)?;
            progress = true;
        }
        if !progress {
            return failure.map_or(Ok(()), Err);
        }
    }
}

fn delete_refs(
    location: &ProjectLocation,
    refs: &[CheckpointRefCleanup],
    stopped: &AtomicBool,
) -> Result<(), String> {
    let input: String = refs
        .iter()
        .flat_map(|entry| {
            // The files a rewind saved have a second ref for the index.
            let index = entry
                .ref_name
                .strip_prefix(REWIND_REF_ROOT)
                .and_then(|_| entry.ref_name.strip_suffix("/files"))
                .map(|key| format!("delete {key}/index\n"));
            std::iter::once(format!("delete {}\n", entry.ref_name)).chain(index)
        })
        .collect();
    let options = GitExecOptions {
        timeout: GIT_TIMEOUT,
        stop: Some(stopped),
        stdin_input: Some(&input),
        ..GitExecOptions::default()
    };
    // The checkout may be gone, so this runs in the repository's own folder. A
    // submodule's names its checkout, which must not be entered.
    exec_git_opts(
        location,
        &["--git-dir=.", "--work-tree=.", "update-ref", "--stdin"],
        &options,
    )
    .map(drop)
}

fn new_row(
    thread: &str,
    item: &str,
    base: Option<&str>,
    captured_at: &str,
    checkout: &Checkout,
) -> CheckpointRepositoryRow {
    let mut row = CheckpointRepositoryRow {
        thread_id: thread.to_owned(),
        checkpoint_item_id: item.to_owned(),
        repository_id: checkout.repository_id.clone(),
        location_kind: String::new(),
        location_distro: None,
        checkout_path: String::new(),
        git_dir: String::new(),
        head_commit: None,
        snapshot_ref: None,
        snapshot_commit: None,
        captured_at: captured_at.to_owned(),
        base_item_id: base.map(str::to_owned),
        changed_files: None,
        safety_snapshot_ref: None,
        restore_phase: "none".to_owned(),
    };
    place(&mut row, checkout);
    row
}

/// Fills in where a repository is now.
fn place(row: &mut CheckpointRepositoryRow, checkout: &Checkout) {
    (row.location_kind, row.location_distro) = place_of(&checkout.location);
    checkout
        .location
        .posix_path()
        .clone_into(&mut row.checkout_path);
    row.git_dir.clone_from(&checkout.git.common_dir);
}

/// `Ok(None)` if the repository already is as it was at the checkpoint.
fn plan_one(
    row: &CheckpointRepositoryRow,
    checkout: &Checkout,
    exclude: Vec<String>,
) -> Outcome<Option<Step>> {
    let location = &checkout.location;
    let refuse = |reason: &str| blocked(&checkout.name, reason);
    let operation = unfinished_operation(&location.host_path(&checkout.git.git_dir));
    if let Some(operation) = operation.map_err(|error| {
        eprintln!("[checkpoints] {}: not read: {error}", checkout.name);
        refuse("it could not be read.")
    })? {
        return Err(refuse(&format!("a {operation} is in progress.")));
    }
    let state = inspect(location, &exclude).map_err(|error| {
        eprintln!("[checkpoints] {}: not read: {error}", checkout.name);
        refuse("it could not be read.")
    })?;
    if state.unmerged {
        return Err(refuse("it has conflicts that are not resolved."));
    }
    if let Some(snapshot) = &row.snapshot_ref {
        let commit = format!("{snapshot}^{{commit}}");
        let saved = git(location, &["rev-parse", "--verify", "--quiet", &commit]);
        if saved.ok().as_deref().map(str::trim) != row.snapshot_commit.as_deref() {
            return Err(refuse("its snapshot is missing."));
        }
    } else if row.head_commit != state.head {
        if let Some(head) = &row.head_commit
            && git(location, &["cat-file", "-e", &format!("{head}^{{tree}}")]).is_err()
        {
            return Err(refuse("the commit it was on no longer exists."));
        }
    } else if !state.dirty() {
        return Ok(None);
    }
    let mut now = row.clone();
    place(&mut now, checkout);
    Ok(Some(Step {
        target: revision(row).to_owned(),
        row: now,
        name: checkout.name.clone(),
        location: location.clone(),
        exclude,
        clean_at: (!state.dirty()).then(|| state.head.unwrap_or_else(|| EMPTY_TREE_OID.to_owned())),
    }))
}

fn record(thread: &str, item: &str, commit: &str, captured_at: &str) -> Value {
    json!({
        "threadId": thread,
        "checkpointItemId": item,
        "ref": checkpoint_ref_name(thread, item),
        "commit": commit,
        "capturedAt": captured_at,
    })
}

/// Turns a checkpoint record into the record of a finished turn. `saved` are
/// the repositories of the checkpoint it began with.
fn add_turn<'v>(
    checkpoint: &mut Value,
    thread: &str,
    base: &str,
    saved: &Value,
    changed: impl Iterator<Item = (&'v str, &'v Value)>,
) {
    let mut all = Vec::new();
    for (repository, files) in changed {
        for file in files.as_array().into_iter().flatten() {
            let mut file = file.clone();
            if repository != ROOT_REPOSITORY_ID {
                file["repositoryId"] = json!(repository);
            }
            all.push(file);
        }
    }
    checkpoint["baseCheckpointItemId"] = json!(base);
    checkpoint["baseRef"] = json!(checkpoint_ref_name(thread, base));
    checkpoint["changedFiles"] = json!(all);
    checkpoint["baseRepositoryIds"] = saved.clone();
}

#[cfg(test)]
pub(crate) mod tests;
