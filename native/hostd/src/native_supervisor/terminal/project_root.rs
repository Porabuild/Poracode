//! `PORACODE_PROJECT_ROOT`: where a worktree's shells, setup scripts and agents
//! find the project's main checkout.

use std::path::{Component, Path, PathBuf};

use serde_json::json;

use crate::db::EmbeddedDb;
use crate::native_supervisor::wsl::location_unc_path;

pub(in crate::native_supervisor) const PROJECT_ROOT: &str = "PORACODE_PROJECT_ROOT";

/// The main checkout of the worktree at `worktree`, as a shell there sees it.
/// `distro` is set for a worktree in WSL.
pub(in crate::native_supervisor) fn project_root(
    db: Option<&EmbeddedDb>,
    distro: Option<&str>,
    worktree: &str,
) -> Option<String> {
    db.and_then(|db| recorded_root(db, worktree))
        .or_else(|| linked_root(distro, worktree))
}

/// The project of a thread folder that Poracode made. The folder itself need
/// not be a Git worktree.
fn recorded_root(db: &EmbeddedDb, worktree: &str) -> Option<String> {
    let rows = db.worktree_repositories(Some(worktree), None).ok()?;
    let project = db
        .execute_op("read_project", &json!({ "id": rows.first()?.project_id }))
        .ok()?;
    let location = &project["location"];
    location["linuxPath"]
        .as_str()
        .or_else(|| location["path"].as_str())
        .map(str::to_owned)
}

/// Follows the `.git` file of a linked worktree to its main checkout.
fn linked_root(distro: Option<&str>, worktree: &str) -> Option<String> {
    let on_host = distro.map_or_else(
        || PathBuf::from(worktree),
        |distro| PathBuf::from(location_unc_path(distro, worktree)),
    );
    let link = std::fs::read_to_string(on_host.join(".git")).ok()?;
    let target = link.strip_prefix("gitdir:")?.trim().replace('\\', "/");
    let (main, _) = target.rsplit_once("/.git/worktrees/")?;
    let absolute = main.starts_with('/') || main.get(1..2) == Some(":");
    if absolute {
        return Some(main.to_owned());
    }
    let mut path = PathBuf::new();
    for part in Path::new(worktree).join(main).components() {
        match part {
            Component::ParentDir => {
                path.pop();
            }
            Component::CurDir => {}
            other => path.push(other),
        }
    }
    Some(path.to_string_lossy().into_owned())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn a_linked_worktree_leads_to_its_main_checkout() {
        let dir = tempfile::tempdir().unwrap();
        let worktree = dir.path().join("work/fix");
        std::fs::create_dir_all(&worktree).unwrap();
        let find = |link: &str| {
            std::fs::write(worktree.join(".git"), link).unwrap();
            project_root(None, None, &worktree.to_string_lossy())
        };
        assert_eq!(
            find("gitdir: /src/acme-workspace/.git/worktrees/fix\n").as_deref(),
            Some("/src/acme-workspace")
        );
        assert_eq!(
            find("gitdir: ../../main/.git/worktrees/fix\n").as_deref(),
            Some(&*dir.path().join("main").to_string_lossy())
        );
        // A submodule is not a worktree of its outer repository.
        assert_eq!(find("gitdir: ../.git/modules/api\n"), None);
        std::fs::remove_file(worktree.join(".git")).unwrap();
        let found = project_root(None, None, &worktree.to_string_lossy());
        assert_eq!(found, None);
    }
}
