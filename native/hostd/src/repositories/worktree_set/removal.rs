//! Taking thread folders away: on request, after a failure and at startup.

use super::*;
use crate::native_supervisor::git_workspace::WorkAtRisk;

/// A checkout that is gone, with the branch made for it.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemovedCheckout {
    pub repository_id: String,
    pub name: String,
    pub(crate) location: ProjectLocation,
    /// `None` when the branch is not one that Poracode made.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}

struct Risk<'r> {
    row: &'r Row,
    work: WorkAtRisk,
}

/// What would be lost under one repository id.
struct Loss {
    repository_id: String,
    name: String,
    work: WorkAtRisk,
    /// Poracode did not make this worktree, so its folder and branch stay.
    kept: bool,
}

impl WorktreeSet {
    /// What removing a thread folder would lose, per repository. A repository
    /// that cannot be read is an error, never "nothing".
    pub(super) fn inspect(&self, project_id: &str, worktree_path: &str) -> Outcome<Value> {
        let location = self.repositories.location(project_id)?;
        let mut rows = self.rows_at(&location, worktree_path)?;
        rows.retain(|row| row.project_id == project_id);
        if rows.is_empty() {
            if !self.is_known_folder(project_id, &location, worktree_path) {
                return Err(folder_not_found());
            }
            let checkouts = self
                .repositories
                .checkouts(project_id, Some(worktree_path))?;
            let listed = checkouts.list.iter().map(|checkout| {
                self.git
                    .work_at_risk(&checkout.location, checkout.branch.as_deref(), &[])
                    .map(|work| Loss {
                        repository_id: checkout.repository_id.clone(),
                        name: checkout.name.clone(),
                        work,
                        kept: false,
                    })
                    .map_err(|error| unchecked(&checkout.name, &error))
            });
            return listed.collect::<Outcome<Vec<_>>>().map(|list| shown(&list));
        }
        Ok(shown(&self.losses(&location, &rows)?))
    }

    /// What is in the folder now. `inspectWorktreeRemoval` and the check before
    /// a removal must count the same way, so both use this.
    fn losses(&self, location: &ProjectLocation, rows: &[Row]) -> Outcome<Vec<Loss>> {
        let all: Vec<&Row> = rows.iter().collect();
        let losses = self
            .risks(&all, rows)?
            .into_iter()
            .map(|risk| Loss {
                repository_id: risk.row.repository_id.clone(),
                name: risk.row.name.clone(),
                work: risk.work,
                kept: !risk.row.created_by_us,
            })
            .collect();
        let loose = loose_at_risk(rows).map_err(|error| unchecked("The thread folder", &error))?;
        Ok(with_loose(losses, loose.len(), &location.project_name()))
    }

    /// Checks every one of `checkouts`, even if one already has work. `rows` are
    /// all rows of the folder.
    fn risks<'r>(&self, checkouts: &[&'r Row], rows: &'r [Row]) -> Outcome<Vec<Risk<'r>>> {
        for_each_repository(checkouts, |row| {
            self.risk(row, rows)
                .map(|work| Risk { row, work })
                .map_err(|error| unchecked(&row.name, &error))
        })
        .into_iter()
        .collect()
    }

    fn risk(&self, row: &Row, rows: &[Row]) -> Result<WorkAtRisk, String> {
        let source = row_location(row).ok_or("The stored folder is not usable.")?;
        let checkout = source.with_worktree_path(&row.checkout_path);
        refuse_link(&source.host_path(&row.checkout_path))?;
        if is_free_folder(&source.host_path(&row.checkout_path)) {
            // Only the branch is left.
            return Ok(WorkAtRisk {
                uncommitted: 0,
                unpushed: self
                    .git
                    .commits_only_here(&source, Some(&row.branch), false)?,
            });
        }
        if !self
            .git
            .is_registered_worktree(&source, &row.checkout_path)?
        {
            return Err(format!(
                "{} is not a worktree of the repository any more.",
                row.checkout_path
            ));
        }
        let inside = paths_inside(&checkout, rows.iter().map(|row| &row.checkout_path));
        self.git.work_at_risk(&checkout, Some(&row.branch), &inside)
    }

    /// Removes the folder of a thread with several repositories. `None` if the
    /// host has no record of it: then it is an ordinary worktree.
    ///
    /// Work that exists nowhere else stops the removal, even a forced one, if
    /// it is more than the user has `confirmed`. The branches are left to the
    /// caller, which knows about pull requests.
    pub(crate) fn remove(
        &self,
        location: &ProjectLocation,
        worktree_path: &str,
        confirmed: &ConfirmedWork,
    ) -> Outcome<Option<Vec<RemovedCheckout>>> {
        let holder = self.lock_for(&self.folder_key(location, worktree_path));
        let _holder = lock(&holder);
        let rows = self.rows_at(location, worktree_path)?;
        if rows.is_empty() {
            return Ok(None);
        }
        // Again, even if the caller has just checked: an agent or a cleanup
        // script may have written more since then.
        self.refuse_work_at_risk(location, worktree_path, &rows, confirmed)?;
        // Read before anything goes: a branch is ours only if Git says so.
        let removed: Vec<RemovedCheckout> = rows
            .iter()
            .filter(|row| row.created_by_us)
            .filter_map(|row| {
                let source = row_location(row)?;
                let ours = match token(row) {
                    None => Ok(true),
                    Some(token) => self.git.owns_branch(&source, &row.branch, &token),
                };
                Some(RemovedCheckout {
                    repository_id: row.repository_id.clone(),
                    name: row.name.clone(),
                    location: source,
                    branch: ours.unwrap_or(false).then(|| row.branch.clone()),
                })
            })
            .collect();
        let folder = rows[0].worktree_path.clone();
        self.set_state(&rows, REMOVING)?;
        if let Err(error) = self
            .git
            .close_processes_in(location, &folder)
            .and_then(|()| self.take_down(&rows, true))
        {
            // The threads stay. Left as it is, the folder would show no
            // repositories, and the next start would go on deleting it.
            self.set_state(&rows, READY)?;
            return Err(CommandError::new(
                500,
                "worktree_remove_failed",
                format!("The thread folder was not removed completely. {error}"),
            ));
        }
        self.db
            .delete_worktree_repositories(&folder, None)
            .map_err(database)?;
        if rows
            .iter()
            .any(|row| row.repository_id == ROOT_REPOSITORY_ID && !row.created_by_us)
        {
            // Poracode did not make this folder, so it stays, with its normal
            // submodule settings and ignore rules.
            let place = location.with_worktree_path(&folder);
            if let Err(error) = self.git.unguard_submodules(&place) {
                eprintln!("[repositories] its submodule settings were not restored: {error}");
            }
            if let Err(error) = self.git.exclude_from_root(&place, &[]) {
                eprintln!(
                    "[repositories] its ignore rules were not restored: {}",
                    error.detail
                );
            }
        }
        self.changed();
        Ok(Some(removed))
    }

    /// Refuses what [`Self::remove`] would refuse now, without changing
    /// anything. Otherwise tells whether the folder holds work at risk.
    pub(crate) fn check_removal(
        &self,
        location: &ProjectLocation,
        worktree_path: &str,
        confirmed: &ConfirmedWork,
    ) -> Outcome<bool> {
        let holder = self.lock_for(&self.folder_key(location, worktree_path));
        let _holder = lock(&holder);
        let rows = self.rows_at(location, worktree_path)?;
        self.refuse_work_at_risk(location, worktree_path, &rows, confirmed)
    }

    /// What removing an ordinary worktree would lose, under the id that
    /// [`Self::inspect`] uses for it. That one also counts the commits of the
    /// branch, which this removal leaves alone.
    fn ordinary_loss(&self, location: &ProjectLocation, path: &str) -> Outcome<Loss> {
        let name = location.with_worktree_path(path).project_name();
        let work = self
            .git
            .work_in_worktree(location, path)
            .map_err(|error| unchecked(&name, &error))?;
        Ok(Loss {
            repository_id: ROOT_REPOSITORY_ID.to_owned(),
            name,
            work,
            kept: false,
        })
    }

    /// The refusal names all work, so that a client can ask about all of it.
    /// Without `rows`, the folder is an ordinary worktree.
    fn refuse_work_at_risk(
        &self,
        location: &ProjectLocation,
        worktree_path: &str,
        rows: &[Row],
        confirmed: &ConfirmedWork,
    ) -> Outcome<bool> {
        let mut losses = if rows.is_empty() {
            vec![self.ordinary_loss(location, worktree_path)?]
        } else {
            self.losses(location, rows)?
        };
        losses.retain(|loss| loss.work.any());
        if losses
            .iter()
            .all(|loss| confirmed.covers(&loss.repository_id, loss.work))
        {
            return Ok(!losses.is_empty());
        }
        let named = |kept: bool| {
            let names: Vec<String> = losses
                .iter()
                .filter(|loss| loss.kept == kept)
                .map(|loss| {
                    format!(
                        "{} ({} uncommitted files, {} commits that are nowhere else)",
                        loss.name, loss.work.uncommitted, loss.work.unpushed
                    )
                })
                .collect();
            names.join(", ")
        };
        let mut message = Vec::new();
        if losses.iter().any(|loss| !loss.kept) {
            message.push(format!(
                "This would delete unsaved work in {}.",
                named(false)
            ));
        }
        if losses.iter().any(|loss| loss.kept) {
            message.push(format!(
                "The folder {worktree_path} stays with its branch and the unsaved work in {}, because Poracode did not make it.",
                named(true)
            ));
        }
        Err(CommandError::new(
            409,
            "repository_work_at_risk",
            message.join(" "),
        ))
    }

    /// `gitRemoveWorktree` for a folder or checkout the host recorded.
    pub(crate) fn remove_requested(&self, payload: &Value) -> Option<Outcome<Value>> {
        let location = parse_location(&payload["projectLocation"])?;
        let path = payload["path"].as_str()?;
        let run = || {
            let confirmed = ConfirmedWork::read(payload)?;
            let wanted = comparable_worktree_path(&location, path);
            let recorded = self
                .db
                .worktree_repositories(None, None)
                .map_err(database)?;
            if let Some(row) = recorded.iter().find(|row| {
                row.repository_id != ROOT_REPOSITORY_ID
                    && comparable_worktree_path(&location, &row.checkout_path) == wanted
            }) {
                return Err(CommandError::new(
                    409,
                    "repository_in_thread_folder",
                    format!(
                        "{} belongs to a thread folder. Remove that folder instead.",
                        row.name
                    ),
                ));
            }
            let force = !confirmed.is_empty() || payload["force"] == true;
            let Some(removed) = self.remove(&location, path, &confirmed)? else {
                // Git deletes an ordinary worktree. A request that only says
                // `force`, to discard one, is not asked about its work.
                if ConfirmedWork::is_stated(payload) {
                    self.git
                        .close_processes_in(&location, path)
                        .map_err(|error| CommandError::new(500, "worktree_remove_failed", error))?;
                    self.refuse_work_at_risk(&location, path, &[], &confirmed)?;
                }
                return Ok(None);
            };
            if payload["deleteBranch"] == true {
                for checkout in &removed {
                    if let Some(branch) = &checkout.branch
                        && let Err(error) =
                            self.git
                                .delete_checked_branch(&checkout.location, branch, force)
                    {
                        eprintln!("[repositories] a branch was kept: {error}");
                    }
                }
            }
            Ok(Some(Value::Null))
        };
        run().transpose()
    }

    /// Takes back what a request made: its checkouts and its branches.
    pub(super) fn roll_back(&self, rows: &[Row]) -> Result<(), String> {
        // A branch carries the request's mark before its worktree exists, so
        // one without the mark proves that nothing was made there.
        let mut made = Vec::new();
        for row in rows {
            let source = row_location(row).ok_or("The stored folder is not usable.")?;
            let token = token(row).ok_or("The request is not recorded.")?;
            if self.git.owns_branch(&source, &row.branch, &token)? {
                made.push((row, source, token));
            }
        }
        let checkouts: Vec<Row> = made.iter().map(|(row, ..)| (*row).clone()).collect();
        self.take_down_with(&checkouts, rows, true)?;
        for (row, source, token) in &made {
            self.git
                .delete_owned_branch(source, &row.branch, token, true)
                .map_err(|error| format!("{}: {error}", row.name))?;
        }
        for row in rows {
            self.db
                .delete_worktree_repositories(&row.worktree_path, Some(&row.repository_id))
                .map_err(|error| error.message)?;
        }
        // The rest of a folder that a failed addition leaves behind.
        if let Some((row, source)) = rows.first().zip(rows.first().and_then(row_location))
            && !rows
                .iter()
                .any(|row| row.repository_id == ROOT_REPOSITORY_ID)
        {
            let place = source.with_worktree_path(&row.worktree_path);
            self.keep_out_of_root(&place)
                .map_err(|error| error.message)?;
        }
        Ok(())
    }

    fn take_down(&self, rows: &[Row], changed_loose: bool) -> Result<(), String> {
        let ours: Vec<Row> = rows
            .iter()
            .filter(|row| row.created_by_us)
            .cloned()
            .collect();
        self.take_down_with(&ours, rows, changed_loose)
    }

    /// Deletes `checkouts`, inner ones first, then the folder that held them.
    /// `rows` are all rows of the folder that this operation knows.
    fn take_down_with(
        &self,
        checkouts: &[Row],
        rows: &[Row],
        changed_loose: bool,
    ) -> Result<(), String> {
        let Some(first) = rows.first() else {
            return Ok(());
        };
        let place = row_location(first)
            .ok_or("The stored folder is not usable.")?
            .with_worktree_path(&first.worktree_path);
        let everything: Vec<Row> = self
            .rows_at(&place, &first.worktree_path)
            .map_err(|error| error.message)?;
        // Look before deleting anything: Git removes a worktree with all that
        // is in it.
        for row in checkouts {
            let source = row_location(row).ok_or("The stored folder is not usable.")?;
            if is_free_folder(&source.host_path(&row.checkout_path)) {
                continue;
            }
            let checkout = source.with_worktree_path(&row.checkout_path);
            let inside = paths_inside(&checkout, everything.iter().map(|row| &row.checkout_path));
            let unknown = self
                .git
                .unknown_repositories(&checkout, &inside)
                .map_err(|error| format!("{}: {error}", row.name))?;
            if let Some(unknown) = unknown.first() {
                return Err(format!(
                    "{} holds a repository that Poracode did not add: {unknown}. Move it away first.",
                    row.name
                ));
            }
        }
        let (root, inner): (Vec<&Row>, Vec<&Row>) = checkouts
            .iter()
            .partition(|row| row.repository_id == ROOT_REPOSITORY_ID);
        let remove = |row: &Row| -> Result<(), String> {
            let source = row_location(row).ok_or("The stored folder is not usable.")?;
            self.git
                .remove_checked_checkout(&source, &row.checkout_path)
                .map_err(|error| format!("{}: {error}", row.name))
        };
        for result in for_each_repository(&inner, |row| remove(row)) {
            result?;
        }
        if let Some(root) = root.first() {
            return remove(root);
        }
        let root_stays = everything
            .iter()
            .any(|row| row.repository_id == ROOT_REPOSITORY_ID);
        let others_stay = everything.iter().any(|row| {
            !rows
                .iter()
                .any(|gone| gone.repository_id == row.repository_id)
        });
        if root_stays || others_stay {
            // Git expects a folder where a submodule is.
            for row in &inner {
                if self.git.is_submodule_path(&place, &row.checkout_path)? {
                    let _ = std::fs::create_dir(place.host_path(&row.checkout_path));
                }
            }
            return Ok(());
        }
        remove_plain_folder(&place, rows, changed_loose)
    }

    pub(super) fn set_state(&self, rows: &[Row], state: &str) -> Outcome<()> {
        let rows: Vec<Row> = rows
            .iter()
            .map(|row| Row {
                state: state.to_owned(),
                ..row.clone()
            })
            .collect();
        self.db
            .save_worktree_repositories(&rows)
            .map(drop)
            .map_err(database)
    }

    // -- Startup ------------------------------------------------------------

    /// Finishes removals and takes back creations that a stopped host left.
    /// Called once at startup, before any thread can run.
    pub(crate) fn recover(&self) {
        let rows = match self.db.worktree_repositories(None, None) {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!(
                    "[repositories] thread folders were not checked: {}",
                    error.message
                );
                return;
            }
        };
        let mut open: BTreeMap<(String, String, String), Vec<Row>> = BTreeMap::new();
        for row in rows.iter().filter(|row| row.state != READY) {
            let request = if row.state == CREATING {
                row.operation_key.clone().unwrap_or_default()
            } else {
                String::new()
            };
            open.entry((row.worktree_path.clone(), row.state.clone(), request))
                .or_default()
                .push(row.clone());
        }
        for ((folder, state, _), group) in open {
            let result = if state == CREATING {
                self.recover_creating(&group)
            } else {
                self.recover_removing(&folder, &group)
            };
            if let Err(error) = result {
                eprintln!("[repositories] the thread folder {folder} was left as it is: {error}");
            }
        }
    }

    /// The thread never started, so only files that Poracode copied are
    /// expected. Anything else stays, and the rows stay with it.
    pub(super) fn recover_creating(&self, rows: &[Row]) -> Result<(), String> {
        for row in rows {
            let source = row_location(row).ok_or("The stored folder is not usable.")?;
            let token = token(row).ok_or("The request is not recorded.")?;
            if !self.git.owns_branch(&source, &row.branch, &token)? {
                continue;
            }
            let work = self
                .risk(row, rows)
                .map_err(|error| format!("{}: {error}", row.name))?;
            if work.unpushed > 0 || work.uncommitted > 0 && !self.is_copy(row, rows, &source)? {
                return Err(format!("{} holds work that is nowhere else.", row.name));
            }
        }
        // A failed addition leaves the rest of the folder alone.
        let whole = match rows.first().zip(rows.first().and_then(row_location)) {
            Some((row, place)) => {
                let known = self.rows_at(&place, &row.worktree_path);
                known.map_err(|error| error.message)?.len() == rows.len()
            }
            None => false,
        };
        if whole && !loose_at_risk(rows)?.is_empty() {
            return Err("It holds files that Poracode did not copy.".to_owned());
        }
        self.roll_back(rows)
    }

    /// Whether the uncommitted changes are still in the source as well.
    fn is_copy(&self, row: &Row, rows: &[Row], source: &ProjectLocation) -> Result<bool, String> {
        let checkout = source.with_worktree_path(&row.checkout_path);
        let inside = paths_inside(&checkout, rows.iter().map(|row| &row.checkout_path));
        let view = self
            .repositories
            .list(&row.project_id, false)
            .map_err(|error| error.message)?;
        let save = |place: &ProjectLocation, inside: &[String]| {
            let saved = self.git.save_changes(place, inside);
            saved.map_err(|error| error.detail)
        };
        let copied = save(&checkout, &inside)?;
        let original = save(source, &known_inside(&view, source))?;
        Ok(copied.same_files(&original))
    }

    fn recover_removing(&self, folder: &str, rows: &[Row]) -> Result<(), String> {
        let ours: Vec<&Row> = rows.iter().filter(|row| row.created_by_us).collect();
        let checked = self
            .risks(&ours, rows)
            .map_err(|error| error.message)
            .and_then(|risks| {
                let safe = risks.iter().all(|risk| !risk.work.any());
                (safe && loose_at_risk(rows)?.is_empty())
                    .then_some(())
                    .ok_or_else(|| "It holds work that is nowhere else.".to_owned())
            })
            .and_then(|()| {
                self.take_down(rows, false)?;
                self.db
                    .delete_worktree_repositories(folder, None)
                    .map(drop)
                    .map_err(|error| error.message)
            });
        if checked.is_err() {
            // Shown again, so the user can decide.
            self.set_state(rows, READY).map_err(|error| error.message)?;
        }
        checked
    }
}

/// Loose files belong to the folder itself, as the root's own changes do.
fn with_loose(mut losses: Vec<Loss>, loose: usize, name: &str) -> Vec<Loss> {
    if loose == 0 {
        return losses;
    }
    if let Some(root) = losses
        .iter_mut()
        .find(|loss| loss.repository_id == ROOT_REPOSITORY_ID)
    {
        root.work.uncommitted += loose;
    } else {
        let work = WorkAtRisk {
            uncommitted: loose,
            unpushed: 0,
        };
        losses.insert(
            0,
            Loss {
                repository_id: ROOT_REPOSITORY_ID.to_owned(),
                name: name.to_owned(),
                work,
                kept: false,
            },
        );
    }
    losses
}

fn shown(losses: &[Loss]) -> Value {
    losses
        .iter()
        .map(|loss| {
            let mut entry = json!({ "repositoryId": loss.repository_id, "name": loss.name,
                "uncommitted": loss.work.uncommitted, "unpushed": loss.work.unpushed });
            if loss.kept {
                entry["kept"] = json!(true);
            }
            entry
        })
        .collect()
}

fn unchecked(name: &str, error: &str) -> CommandError {
    CommandError::new(
        502,
        "repository_check_failed",
        format!("{name} could not be checked for unsaved work: {error}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn loss(id: &str, uncommitted: usize, unpushed: usize) -> Loss {
        Loss {
            repository_id: id.to_owned(),
            name: id.to_owned(),
            work: WorkAtRisk {
                uncommitted,
                unpushed,
            },
            kept: false,
        }
    }

    #[test]
    fn loose_files_and_the_changes_of_the_root_are_one_entry() {
        let both = with_loose(vec![loss("", 2, 1), loss("api", 1, 0)], 3, "acme-workspace");
        let ids: Vec<&str> = both
            .iter()
            .map(|loss| loss.repository_id.as_str())
            .collect();
        assert_eq!(ids, ["", "api"]);
        assert_eq!((both[0].work.uncommitted, both[0].work.unpushed), (5, 1));
        let confirmed = |uncommitted: usize| {
            let request = json!({ "confirmedRepositoryWork": [
                { "repositoryId": "", "uncommitted": uncommitted, "unpushed": 1 },
            ] });
            ConfirmedWork::read(&request).is_ok_and(|seen| seen.covers("", both[0].work))
        };
        assert!(confirmed(5) && !confirmed(4) && !confirmed(3));
        let only_loose = with_loose(vec![loss("api", 1, 0)], 3, "acme-workspace");
        assert_eq!(only_loose[0].name, "acme-workspace");
        assert_eq!(only_loose[0].work.uncommitted, 3);
    }
}
