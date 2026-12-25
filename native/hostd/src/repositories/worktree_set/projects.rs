//! Projects made of separate folders. Such a project has a small folder of its
//! own that Poracode keeps, because everything else expects one location.

use super::*;
use crate::project_commands::{derive_location, publish_projects_changed, validate_name};

const OWN_FOLDERS: &str = "/.poracode/projects/";
const MAX_FOLDERS: usize = 200;

/// Whether Poracode made this project folder, judged by its path.
pub(crate) fn is_own_project_folder(location: &ProjectLocation) -> bool {
    let path = location.posix_path().replace('\\', "/");
    path.rsplit_once(OWN_FOLDERS)
        .is_some_and(|(_, name)| !name.trim_end_matches('/').contains('/'))
}

impl WorktreeSet {
    /// Checks every folder, then makes the project's own folder, the project
    /// and its repositories, or nothing.
    pub(super) fn create_project(&self, payload: &Value) -> Outcome<Value> {
        let name = text(payload, "name")?.trim();
        validate_name(name)?;
        let paths = strings(&payload["paths"]);
        if paths.is_empty() || paths.len() > MAX_FOLDERS {
            return Err(invalid("Pick between 1 and 200 folders."));
        }
        let base = parse_location(&derive_location(&paths[0], cfg!(windows)))
            .ok_or_else(|| invalid("The folder path is not valid."))?;
        let mut seen = HashSet::new();
        let mut added = Vec::new();
        for path in &paths {
            let (path, folder) = checked_repository(&base, path).map_err(|error| {
                CommandError::new(
                    error.status,
                    &error.code,
                    format!("{path}: {}", error.message),
                )
            })?;
            if !seen.insert(folder.common_dir) {
                return Err(CommandError::new(
                    409,
                    "repository_already_added",
                    format!("{path}: this repository is picked twice."),
                ));
            }
            added.push(json!({
                "repositoryId": format!("{ADDED_PREFIX}{}", uuid::Uuid::new_v4()),
                "path": path,
            }));
        }

        let id = uuid::Uuid::new_v4().to_string();
        let broken = |error: String| CommandError::new(500, "project_directory_failed", error);
        let root = self.git.project_folder_root(&base).map_err(broken)?;
        let folder = child_path(
            &base.with_worktree_path(&root),
            &format!("{}-{}", self.git.folder_name(name), &id[..8]),
        );
        let place = base.with_worktree_path(&folder);
        self.git
            .create_parent_folder(&base, &folder)
            .and_then(|()| {
                std::fs::create_dir(place.host_path(&folder)).map_err(|error| error.to_string())
            })
            .map_err(broken)?;
        let mut project = json!({
            "id": id,
            "name": name,
            "location": place,
            "createdAt": poracode_hostdb_writer::writer::now_iso(),
        });
        if let Some(workspace) = payload["workspaceId"].as_str() {
            project["workspaceId"] = json!(workspace);
        }
        // New projects sort above the existing ones.
        let order = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()
            .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok())
            .map_or(0, |ms| -ms);
        let saved = self
            .fault("project")
            .and_then(|()| {
                self.db
                    .execute_op(
                        "register_project",
                        &json!({ "project": project, "sortOrder": order,
                            "addedRepositories": added }),
                    )
                    .map_err(database)
            })
            .and_then(|existing| {
                if existing.is_null() {
                    Ok(())
                } else {
                    Err(broken("The project folder is in use.".to_owned()))
                }
            });
        if let Err(error) = saved {
            let _ = std::fs::remove_dir(place.host_path(&folder));
            return Err(error);
        }
        if let Err(error) = publish_projects_changed(&self.db, &self.events) {
            eprintln!("[repositories] change notice failed: {error}");
        }
        Ok(project)
    }

    /// Removes the folder Poracode made for a deleted project. The user's own
    /// folders are never touched, and neither is a file they put in this one.
    pub(crate) fn remove_project_folder(&self, location: &Value) {
        let Some(location) = parse_location(location) else {
            return;
        };
        let folder = location.posix_path();
        let ours = is_own_project_folder(&location)
            || self.git.project_folder_root(&location).is_ok_and(|root| {
                discovery::relative_to(&location.with_worktree_path(&root), folder)
                    .is_some_and(|name| !name.is_empty() && !name.contains('/'))
            });
        if !ours {
            return;
        }
        let path = location.host_path(folder);
        let _ = std::fs::remove_file(path.join(".DS_Store"));
        if let Err(error) = std::fs::remove_dir(&path)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            eprintln!(
                "[repositories] the folder of a deleted project was kept: {}: {error}",
                path.display()
            );
        }
    }

    /// Moves a project's records to the folder the user moved it to and
    /// reconnects its thread folders. `None` for a project with one repository.
    pub(crate) fn relocate(&self, payload: &Value) -> Option<Outcome<Value>> {
        let project_id = payload["projectId"].as_str()?;
        let run = || {
            let next = parse_location(&payload["newLocation"])
                .ok_or_else(|| invalid("The new folder is not valid."))?;
            let old = self.repositories.location(project_id)?;
            let view = self.repositories.list(project_id, false);
            let rows = self
                .db
                .worktree_repositories(None, Some(project_id))
                .map_err(database)?;
            let scan = discovery::discover(&next).map_err(unreadable)?;
            if view.is_ok_and(|view| view.layout == Layout::Separate) {
                return Err(invalid(
                    "This project has no folder of its own. Add its repositories again from their new place.",
                ));
            }
            if scan.root.is_none() && scan.found.is_empty() {
                // Not a folder of repositories: the ordinary check explains it.
                return Ok(None);
            }
            if scan.root.is_some() && rows.is_empty() {
                return Ok(None);
            }
            let mut moved: BTreeMap<String, Vec<String>> = BTreeMap::new();
            let mut changed = Vec::new();
            for mut row in rows {
                if old.with_worktree_path(&row.source_path).identity() == old.identity() {
                    row.source_path = next.posix_path().to_owned();
                } else if let Some(relative) = discovery::relative_to(&old, &row.source_path) {
                    row.source_path = child_path(&next, &relative);
                } else {
                    continue;
                }
                moved
                    .entry(row.source_path.clone())
                    .or_default()
                    .push(row.checkout_path.clone());
                changed.push(row);
            }
            if scan.root.is_some() {
                moved.entry(next.posix_path().to_owned()).or_default();
            }
            let mut repaired = 0;
            for (source, checkouts) in moved {
                let there: Vec<String> = checkouts
                    .into_iter()
                    .filter(|path| next.host_path(path).exists())
                    .collect();
                let source = next.with_worktree_path(&source);
                self.git
                    .repair_worktrees(&source, &there)
                    .map_err(|error| {
                        CommandError::new(
                            400,
                            "project_relocate_failed",
                            format!("{}: {error}", source.project_name()),
                        )
                    })?;
                repaired += there.len();
            }
            self.db
                .save_worktree_repositories(&changed)
                .map_err(database)?;
            Ok(Some(json!({ "repairedWorktrees": repaired })))
        };
        run().transpose()
    }
}
