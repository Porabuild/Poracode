//! Which repositories a thread gets when no client chose them.

use super::*;

/// Without a stored choice, a project with more repositories asks for one.
const PRESELECTED: usize = 8;

/// Whose repositories a thread takes over when the request names none.
#[derive(Clone, Copy)]
pub(crate) enum Parent<'a> {
    /// The project's last choice.
    None,
    /// The thread that works in this folder.
    Worktree(&'a str),
}

/// A saved script to run once in a new checkout.
pub(crate) struct Setup {
    pub(crate) name: String,
    pub(crate) folder: String,
    pub(crate) script: String,
}

impl WorktreeSet {
    /// The setup scripts of a new thread folder, the root's first. Only scripts
    /// saved in Poracode count, never ones found in a repository.
    pub(crate) fn setup_scripts(&self, project: &Value, path: &str) -> Outcome<Vec<Setup>> {
        let of_project = project["scripts"]["setupScript"]
            .as_str()
            .unwrap_or_default();
        let project_id = text(project, "id")?;
        let location = self.repositories.location(project_id)?;
        let mut rows = self.rows_at(&location, path)?;
        rows.retain(|row| row.project_id == project_id);
        let saved = self
            .db
            .project_repository_choices(project_id)
            .map_err(database)?
            .repositories;
        let mut setups: Vec<Setup> = rows
            .into_iter()
            .map(|row| Setup {
                script: if row.repository_id == ROOT_REPOSITORY_ID {
                    of_project.to_owned()
                } else {
                    saved
                        .iter()
                        .find(|known| known.repository_id == row.repository_id)
                        .and_then(|known| known.setup_script.clone())
                        .unwrap_or_default()
                },
                name: row.name,
                folder: row.checkout_path,
            })
            .collect();
        if setups.is_empty() {
            setups.push(Setup {
                name: location.project_name(),
                folder: path.to_owned(),
                script: of_project.to_owned(),
            });
        }
        setups.retain(|setup| !setup.script.trim().is_empty());
        Ok(setups)
    }

    /// Whether threads of this project can have several repositories.
    pub(crate) fn has_several(&self, project_id: &str) -> Outcome<bool> {
        Ok(self.repositories.list(project_id, false)?.layout != Layout::Single)
    }

    /// Whether a thread that nobody chose repositories for still needs its own
    /// folder: the user has chosen some before, or there is no other place.
    pub(crate) fn wants_folder(&self, project_id: &str) -> Outcome<bool> {
        let view = self.repositories.list(project_id, false)?;
        // The stored choice counts even if all it named is gone since then.
        let chosen = || -> Outcome<bool> {
            let choices = self.db.project_repository_choices(project_id);
            Ok(choices.map_err(database)?.last_selection.is_some())
        };
        Ok(match view.layout {
            Layout::Single => false,
            Layout::Separate => true,
            Layout::Superproject | Layout::Folder => chosen()?,
        })
    }

    /// The `selections` of a new thread folder. `requested` is a list of
    /// `{ repositoryId, baseBranch? }`. A repository that cannot be used is an
    /// error, never left out.
    pub(crate) fn choose(
        &self,
        project_id: &str,
        requested: Option<&Value>,
        parent: Parent<'_>,
        transfer: bool,
    ) -> Outcome<Value> {
        let project = self.project(project_id)?;
        let view = self.repositories.list(project_id, false)?;
        if view.layout == Layout::Single {
            return Err(invalid(
                "This project has one repository. Leave out the repositories.",
            ));
        }
        let mut wanted = match (requested, parent) {
            (Some(requested), _) => requested_repositories(requested)?,
            (None, Parent::Worktree(path)) => self.repositories_of(project_id, path)?,
            (None, Parent::None) => {
                // The view leaves out what is gone. Here that is an error, or,
                // if nothing else is left of the choice, the ordinary default.
                let last = self
                    .db
                    .project_repository_choices(project_id)
                    .map_err(database)?
                    .last_selection
                    .filter(|last| {
                        view.last_selection.is_some()
                            || last.iter().all(|id| id == ROOT_REPOSITORY_ID)
                    });
                last_or_all(&view, last.as_deref())?
            }
        };
        if view
            .repositories
            .iter()
            .any(|entry| entry.source == Source::Root)
            && !wanted.iter().any(|(id, _)| id == ROOT_REPOSITORY_ID)
        {
            wanted.insert(0, (ROOT_REPOSITORY_ID.to_owned(), None));
        }
        if wanted.is_empty() {
            return Err(invalid("Select at least one repository."));
        }
        let pairs: Vec<(String, String)> = wanted
            .iter()
            .map(|(id, base)| (id.clone(), base.clone().unwrap_or_default()))
            .collect();
        let picked = pick(&view, &pairs)?;
        for_each_repository(&picked, |(entry, base)| {
            let base = if base.is_empty() {
                self.default_base(&project, entry, transfer)?
            } else {
                base.clone()
            };
            Ok(json!({ "repositoryId": entry.id, "baseBranch": base }))
        })
        .into_iter()
        .collect::<Outcome<Vec<_>>>()
        .map(Value::Array)
    }

    /// The selection that adds one repository to a thread.
    pub(crate) fn choose_one(
        &self,
        project_id: &str,
        repository_id: &str,
        base_branch: Option<&str>,
    ) -> Outcome<Value> {
        let project = self.project(project_id)?;
        let view = self.repositories.list(project_id, false)?;
        let wanted = [(
            repository_id.to_owned(),
            base_branch.unwrap_or_default().to_owned(),
        )];
        let picked = pick(&view, &wanted)?;
        let Some((entry, base)) = picked.first() else {
            return Err(invalid("Select a repository."));
        };
        let base = match base.as_str() {
            "" => self.default_base(&project, entry, false)?,
            base => base.to_owned(),
        };
        Ok(json!({ "repositoryId": entry.id, "baseBranch": base }))
    }

    /// See [`Repositories::briefing`].
    pub(crate) fn briefing(
        &self,
        project_id: &str,
        worktree_path: Option<&str>,
    ) -> Outcome<Option<String>> {
        self.repositories.briefing(project_id, worktree_path)
    }

    fn repositories_of(
        &self,
        project_id: &str,
        path: &str,
    ) -> Outcome<Vec<(String, Option<String>)>> {
        let location = self.repositories.location(project_id)?;
        let mut rows = self.rows_at(&location, path)?;
        rows.retain(|row| row.project_id == project_id);
        // An ordinary worktree holds the project's own repository only.
        Ok(rows
            .into_iter()
            .map(|row| (row.repository_id, None))
            .collect())
    }
}

fn requested_repositories(requested: &Value) -> Outcome<Vec<(String, Option<String>)>> {
    let list = requested
        .as_array()
        .ok_or_else(|| invalid("repositories must be a list."))?;
    let mut seen = HashSet::new();
    list.iter()
        .map(|entry| {
            let id = text(entry, "repositoryId")?;
            if !seen.insert(id) {
                return Err(invalid("A repository is selected twice."));
            }
            let base = match &entry["baseBranch"] {
                Value::Null => None,
                Value::String(base) if !base.is_empty() => Some(base.clone()),
                _ => return Err(invalid("baseBranch must name a branch.")),
            };
            Ok((id.to_owned(), base))
        })
        .collect()
}

fn last_or_all(
    view: &ProjectRepositories,
    last: Option<&[String]>,
) -> Outcome<Vec<(String, Option<String>)>> {
    let choosable: Vec<&ProjectRepository> = view
        .repositories
        .iter()
        .filter(|entry| entry.source != Source::Root && !entry.hidden)
        .collect();
    let ids: Vec<&str> = match last {
        Some(last) => last
            .iter()
            .map(String::as_str)
            .filter(|id| *id != ROOT_REPOSITORY_ID)
            .filter(|id| !view.repositories.iter().any(|e| e.id == *id && e.hidden))
            .collect(),
        None => {
            let ready = choosable.iter().filter(|entry| entry.state == State::Ready);
            let ids: Vec<&str> = ready.map(|entry| entry.id.as_str()).collect();
            if ids.len() > PRESELECTED {
                return Err(invalid(format!(
                    "This project has {} repositories. Name the ones to use.",
                    ids.len()
                )));
            }
            ids
        }
    };
    Ok(ids.into_iter().map(|id| (id.to_owned(), None)).collect())
}
