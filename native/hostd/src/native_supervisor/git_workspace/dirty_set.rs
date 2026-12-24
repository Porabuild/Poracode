//! What `git status` reports under a project directory, with a fingerprint of
//! each path, so two reads show which files were written between them.

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::UNIX_EPOCH;

use serde::Deserialize;
use serde_json::Value;

use super::{ProjectLocation, exec_git, location_unc_path, parse_status_porcelain_v2};

/// Above this many dirty paths a snapshot costs more than it is worth.
const MAX_PATHS: usize = 2_000;

fn fingerprint(path: PathBuf) -> String {
    let Ok(metadata) = path.symlink_metadata() else {
        return "missing".to_owned();
    };
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |time| time.as_nanos());
    format!("{}:{modified}", metadata.len())
}

/// `None` when `location` is not a git worktree, git fails, or too much is dirty.
pub(in crate::native_supervisor) fn read_dirty_set(
    location: &Value,
) -> Option<HashMap<String, String>> {
    let location = ProjectLocation::deserialize(location).ok()?;
    // The pathspec keeps a project inside a larger repository to its subtree.
    let output = exec_git(
        &location,
        &[
            "status",
            "--porcelain=v2",
            "--untracked-files=all",
            "--",
            ".",
        ],
    )
    .ok()?;
    let parsed = parse_status_porcelain_v2(&output);
    let mut paths: Vec<String> = parsed
        .staged
        .into_iter()
        .chain(parsed.unstaged)
        .map(|change| change.path)
        .chain(parsed.conflict_files)
        .collect();
    paths.sort_unstable();
    paths.dedup();
    if paths.len() > MAX_PATHS {
        return None;
    }
    let root = match &location {
        ProjectLocation::Posix { path, .. } | ProjectLocation::Windows { path, .. } => {
            PathBuf::from(path)
        }
        ProjectLocation::Wsl {
            distro, linux_path, ..
        } => PathBuf::from(location_unc_path(distro, linux_path)),
    };
    Some(
        paths
            .into_iter()
            .map(|path| {
                let print = fingerprint(root.join(&path));
                (path, print)
            })
            .collect(),
    )
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_written_file_changes_the_snapshot_of_its_project_only() {
        let repo = tempfile::tempdir().expect("repo");
        let init = std::process::Command::new("git")
            .args(["init", "--quiet"])
            .current_dir(repo.path())
            .status()
            .expect("git");
        assert!(init.success());
        let project = repo.path().join("project");
        std::fs::create_dir(&project).expect("project");
        let kind = if cfg!(windows) { "windows" } else { "posix" };
        let location = json!({"kind":kind,"path":project.to_string_lossy()});
        std::fs::write(repo.path().join("outside"), "one").expect("write");
        assert_eq!(read_dirty_set(&location), Some(HashMap::new()));
        std::fs::write(project.join("file"), "one").expect("write");
        let first = read_dirty_set(&location).expect("dirty");
        assert_eq!(first.keys().collect::<Vec<_>>(), ["file"]);
        std::fs::write(project.join("file"), "longer").expect("write");
        assert_ne!(read_dirty_set(&location).expect("dirty"), first);
    }
}
