//! Which repositories a request takes, on which branch, and in which folders.

use super::*;

const NAME_ATTEMPTS: usize = 200;

impl WorktreeSet {
    /// The base of a repository that the caller did not name: the pinned or
    /// default branch, or where the changes to move are now.
    pub(super) fn default_base(
        &self,
        project: &Value,
        root: &ProjectRepository,
        transfer: bool,
    ) -> Outcome<String> {
        let implicit = if transfer {
            None
        } else {
            let snapshot = self
                .git
                .dispatch(
                    "gitProjectSnapshot",
                    &json!({ "projectLocation": root.location, "includeGhCheck": false }),
                )
                .map_err(|error| git_failed(&root.name, READ_BRANCHES, error))?;
            let of_project = (root.source == Source::Root)
                .then(|| project["worktreeBaseBranch"].as_str())
                .flatten();
            let pinned = root.base_branch.as_deref().or(of_project);
            crate::app_controls::implicit_base(pinned, &snapshot)
        };
        Ok(implicit
            .or_else(|| root.current_branch.clone())
            .unwrap_or_else(|| "HEAD".to_owned()))
    }

    pub(super) fn resolve_bases(
        &self,
        chosen: Vec<(ProjectRepository, String)>,
    ) -> Outcome<Vec<Selected>> {
        let bases = for_each_repository(&chosen, |(entry, base)| {
            self.git
                .resolve_base(&entry.location, base)
                .map_err(|error| git_failed(&entry.name, READ_BRANCHES, error))
        });
        chosen
            .into_iter()
            .zip(bases)
            .map(|((repository, wanted), base)| match base? {
                Some((base, commit)) => Ok(Selected {
                    repository,
                    base,
                    commit,
                }),
                None => Err(CommandError::new(
                    409,
                    "repository_branch_missing",
                    format!("{} has no branch {wanted}.", repository.name),
                )),
            })
            .collect()
    }

    /// A branch name that is free in every repository, with its folder.
    pub(super) fn choose_name(
        &self,
        project: &Value,
        location: &ProjectLocation,
        view: &ProjectRepositories,
        selected: &[Selected],
        wanted: Option<&str>,
    ) -> Outcome<(String, String)> {
        let wanted = wanted
            .map(str::trim)
            .filter(|branch| !branch.is_empty())
            .map_or_else(crate::app_controls::generate_worktree_branch, str::to_owned);
        if !self.git.valid_branch_name(&wanted) {
            return Err(invalid("The branch name is not valid."));
        }
        let placement = self.placement(project, location, selected);
        let recorded = self
            .db
            .worktree_repositories(None, None)
            .map_err(database)?;
        let folders: HashSet<String> = recorded
            .iter()
            .map(|row| comparable_worktree_path(location, &row.worktree_path))
            .collect();
        for attempt in 1..=NAME_ATTEMPTS {
            let branch = if attempt == 1 {
                wanted.clone()
            } else {
                format!("{wanted}-{attempt}")
            };
            let folder = self.folder_for(location, view, selected, &branch, placement.as_ref())?;
            if folders.contains(&comparable_worktree_path(location, &folder))
                || std::fs::symlink_metadata(location.host_path(&folder)).is_ok()
            {
                continue;
            }
            let free = for_each_repository(selected, |entry| {
                self.git
                    .branch_is_free(&entry.repository.location, &branch)
                    .map_err(|error| git_failed(&entry.repository.name, READ_BRANCHES, error))
            });
            if free
                .into_iter()
                .collect::<Outcome<Vec<_>>>()?
                .into_iter()
                .all(|free| free)
            {
                return Ok((branch, folder));
            }
        }
        Err(CommandError::new(
            409,
            "repository_worktree_failed",
            format!("No free branch name was found for {wanted}."),
        ))
    }

    /// The user's worktree folder settings. A thread folder may be inside the
    /// project only if all it holds is the project and its submodules.
    pub(super) fn placement(
        &self,
        project: &Value,
        location: &ProjectLocation,
        selected: &[Selected],
    ) -> Option<(String, bool)> {
        let mut settings = self
            .settings
            .as_ref()
            .and_then(|settings| {
                settings.persisted_settings_for_keys(&[
                    "worktreeStorageMode",
                    "worktreeBasePath",
                    "wslWorktreeBasePath",
                ])
            })
            .unwrap_or_default();
        let mut own = project["worktreeLocation"].clone();
        let may_nest = selected
            .iter()
            .any(|entry| entry.repository.source == Source::Root)
            && selected
                .iter()
                .all(|entry| entry.repository.source == Source::Root || entry.repository.submodule);
        if !may_nest {
            for saved in [&mut settings, &mut own] {
                if let Some(saved) = saved.as_object_mut() {
                    saved.remove("worktreeStorageMode");
                    saved.remove("mode");
                }
            }
        }
        crate::http_v3::workspace::worktree_placement(&settings, &own, &json!(location))
    }

    pub(super) fn folder_for(
        &self,
        location: &ProjectLocation,
        view: &ProjectRepositories,
        selected: &[Selected],
        branch: &str,
        placement: Option<&(String, bool)>,
    ) -> Outcome<String> {
        let name = &selected[0].repository.name;
        let folder = |placement| {
            self.git
                .thread_folder(location, branch, placement)
                .map_err(|error| failed(name, error))
        };
        let wanted = folder(placement)?;
        // The host only offers a place inside the project when that is allowed.
        let nested = placement.is_some_and(|(_, inside)| *inside);
        if nested || self.repository_around(location, view, &wanted).is_none() {
            return Ok(wanted);
        }
        let built_in = folder(None)?;
        match self.repository_around(location, view, &built_in) {
            None => Ok(built_in),
            Some(around) => Err(failed(
                name,
                format!(
                    "the worktree folder is inside the repository {around}. Choose another folder in Settings."
                ),
            )),
        }
    }

    /// The project repository that contains `folder`. Build tools search the
    /// parent folders, so a thread folder there would mix two repositories.
    pub(super) fn repository_around(
        &self,
        location: &ProjectLocation,
        view: &ProjectRepositories,
        folder: &str,
    ) -> Option<String> {
        let folder = location.with_worktree_path(&comparable_worktree_path(location, folder));
        view.repositories
            .iter()
            .find(|entry| {
                let path = comparable_worktree_path(location, entry.location.posix_path());
                discovery::relative_to(&location.with_worktree_path(&path), folder.posix_path())
                    .is_some()
            })
            .map(|entry| entry.name.clone())
    }

    /// Folder names for added repositories, next to everything else that is or
    /// can be in the thread folder.
    pub(super) fn added_names(
        &self,
        view: &ProjectRepositories,
        selected: &[Selected],
        taken: Vec<String>,
    ) -> Outcome<HashMap<String, String>> {
        let mut taken: HashSet<String> = taken.iter().map(|name| name.to_lowercase()).collect();
        taken.insert(".git".to_owned());
        for entry in &view.repositories {
            if entry.source == Source::Found
                && let Some(first) = entry.id.split('/').next()
            {
                taken.insert(first.to_lowercase());
            }
        }
        if let Some(root) = selected
            .iter()
            .find(|entry| entry.repository.source == Source::Root)
        {
            let names = self
                .git
                .names_in(&root.repository.location, &root.commit)
                .map_err(|error| git_failed(&root.repository.name, READ_FOLDER, error))?;
            taken.extend(names.iter().map(|name| name.to_lowercase()));
        }
        let mut names = HashMap::new();
        for entry in selected {
            if entry.repository.source != Source::Added {
                continue;
            }
            let name = self.git.folder_name(&entry.repository.name);
            let mut free = name.clone();
            let mut number = 2;
            while !taken.insert(free.to_lowercase()) {
                free = format!("{name}-{number}");
                number += 1;
            }
            names.insert(entry.repository.id.clone(), free);
        }
        Ok(names)
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn steps(
        &self,
        project_id: &str,
        place: &ProjectLocation,
        branch: &str,
        key: &str,
        view: &ProjectRepositories,
        selected: Vec<Selected>,
        names: HashMap<String, String>,
        changes: Vec<Option<SavedChanges>>,
    ) -> Vec<Step> {
        let (kind, distro) = place_of(place);
        let folder = place.posix_path();
        selected
            .into_iter()
            .zip(changes)
            .map(|(entry, changes)| {
                let repository = entry.repository;
                let checkout_path = match repository.source {
                    Source::Root => folder.to_owned(),
                    Source::Found => child_path(place, &repository.id),
                    Source::Added => child_path(
                        place,
                        names
                            .get(&repository.id)
                            .map_or("repository", String::as_str),
                    ),
                };
                Step {
                    source_inside: known_inside(view, &repository.location),
                    row: Row {
                        worktree_path: folder.to_owned(),
                        repository_id: repository.id,
                        project_id: project_id.to_owned(),
                        name: repository.name,
                        location_kind: kind.clone(),
                        location_distro: distro.clone(),
                        source_path: repository.location.posix_path().to_owned(),
                        checkout_path,
                        branch: branch.to_owned(),
                        base_ref: Some(entry.base.clone()),
                        base_commit: Some(entry.commit),
                        created_by_us: true,
                        state: CREATING.to_owned(),
                        operation_key: Some(key.to_owned()),
                        copied_files: None,
                    },
                    source: repository.location,
                    base: entry.base,
                    copy_patterns: strings(&repository.copy_patterns.unwrap_or_default()),
                    changes,
                }
            })
            .collect()
    }

    pub(super) fn save(&self, steps: &[Step], state: &str) -> Outcome<()> {
        let rows: Vec<Row> = steps
            .iter()
            .map(|step| Row {
                state: state.to_owned(),
                ..step.row.clone()
            })
            .collect();
        self.db
            .save_worktree_repositories(&rows)
            .map(drop)
            .map_err(database)
    }
}

pub(super) fn selections(payload: &Value) -> Outcome<Vec<(String, String)>> {
    let mut seen = HashSet::new();
    let list = payload["selections"]
        .as_array()
        .filter(|list| !list.is_empty())
        .ok_or_else(|| invalid("Select at least one repository."))?;
    list.iter()
        .map(|entry| {
            let id = text(entry, "repositoryId")?;
            if !seen.insert(id) {
                return Err(invalid("A repository is selected twice."));
            }
            Ok((id.to_owned(), text(entry, "baseBranch")?.to_owned()))
        })
        .collect()
}

pub(super) fn pick(
    view: &ProjectRepositories,
    selections: &[(String, String)],
) -> Outcome<Vec<(ProjectRepository, String)>> {
    selections
        .iter()
        .map(|(id, base)| {
            let entry = view
                .repositories
                .iter()
                .find(|entry| entry.id == *id && !entry.hidden)
                .ok_or_else(|| {
                    let mut error = repository_not_found();
                    error.message = format!("The repository {id:?} is not in the project.");
                    error
                })?;
            if entry.state != State::Ready {
                return Err(CommandError::new(
                    409,
                    "repository_not_ready",
                    format!("{} is not on this machine.", entry.name),
                ));
            }
            Ok((entry.clone(), base.clone()))
        })
        .collect()
}

/// The root first, then as the project lists them.
pub(super) fn in_project_order(
    view: &ProjectRepositories,
    chosen: &mut [(ProjectRepository, String)],
) {
    chosen.sort_by_key(|(entry, _)| view.repositories.iter().position(|it| it.id == entry.id));
}
