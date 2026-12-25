#![allow(clippy::unwrap_used)]

use super::*;
use crate::repositories::tests::{folder, git, make_repository};

fn posix(root: &Path) -> ProjectLocation {
    crate::repositories::parse_location(&folder(root)).unwrap()
}

fn paths(discovery: &Discovery) -> Vec<&str> {
    discovery
        .found
        .iter()
        .map(|found| found.path.as_str())
        .collect()
}

#[test]
fn finds_repositories_two_levels_down_and_no_further() {
    let dir = tempfile::tempdir().unwrap();
    for name in ["api", "apps/web-app", "apps/tools/deep", "node_modules/lib"] {
        make_repository(&dir.path().join(name));
    }
    make_repository(&dir.path().join("api/inner"));
    let found = discover(&posix(dir.path())).unwrap();
    assert_eq!(paths(&found), ["api", "apps/web-app"]);
    assert!(found.root.is_none() && !found.truncated);
}

#[test]
fn submodules_are_missing_or_not_downloaded_until_they_are_ready() {
    let dir = tempfile::tempdir().unwrap();
    make_repository(dir.path());
    make_repository(&dir.path().join("deep/er/than/two"));
    fs::create_dir(dir.path().join("web-app")).unwrap();
    let module = |name: &str| format!("[submodule \"{name}\"]\n\tpath = {name}\n\turl = ./x\n");
    let text: String = ["deep/er/than/two", "gone", "web-app", "../escape"]
        .into_iter()
        .map(module)
        .collect();
    fs::write(dir.path().join(".gitmodules"), text).unwrap();
    let scan = discover(&posix(dir.path())).unwrap();
    assert_eq!(paths(&scan), ["deep/er/than/two", "gone", "web-app"]);
    assert!(scan.found.iter().all(|found| found.submodule));
    assert!(matches!(scan.found[0].probe, Probe::Ready(_)));
    assert_eq!(scan.found[1].probe, Probe::Missing);
    assert_eq!(scan.found[2].probe, Probe::Empty);
    assert!(scan.is_current());

    make_repository(&dir.path().join("web-app"));
    assert!(!scan.is_current(), "a download makes the scan stale");
}

#[test]
fn skips_ignored_folders_and_linked_worktrees() {
    let dir = tempfile::tempdir().unwrap();
    make_repository(dir.path());
    fs::write(dir.path().join(".gitignore"), "vendor/\n").unwrap();
    make_repository(&dir.path().join("vendor/lib"));
    make_repository(&dir.path().join("api"));
    git(
        &dir.path().join("api"),
        &["commit", "-q", "--allow-empty", "-m", "x"],
    );
    git(
        &dir.path().join("api"),
        &["worktree", "add", "-q", "../api-fix"],
    );
    assert_eq!(paths(&discover(&posix(dir.path())).unwrap()), ["api"]);
}

#[test]
fn a_new_or_removed_repository_makes_the_scan_stale() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("apps")).unwrap();
    let scan = discover(&posix(dir.path())).unwrap();
    assert!(scan.is_current());
    // Folder times are coarse on some systems.
    std::thread::sleep(std::time::Duration::from_millis(20));
    make_repository(&dir.path().join("apps/api"));
    assert!(!scan.is_current());
}

#[test]
fn a_hundred_repositories_need_no_process_each() {
    let dir = tempfile::tempdir().unwrap();
    for index in 0..100 {
        make_repository(&dir.path().join(format!("repo-{index:03}")));
    }
    let start = std::time::Instant::now();
    let scan = discover(&posix(dir.path())).unwrap();
    assert_eq!(scan.found.len(), 100);
    assert!(scan.is_current());
    assert!(start.elapsed() < std::time::Duration::from_secs(5));
}

#[test]
fn an_unreadable_project_is_an_error() {
    let dir = tempfile::tempdir().unwrap();
    assert!(discover(&posix(&dir.path().join("gone"))).is_err());
}

#[test]
fn compares_paths_inside_the_project_only() {
    let location = |path: &str, kind: &str| {
        crate::repositories::parse_location(&serde_json::json!({ "kind": kind, "path": path }))
            .unwrap()
    };
    let project = location("/work/acme/", "posix");
    assert_eq!(
        relative_to(&project, "/work/acme/./api/").as_deref(),
        Some("api")
    );
    for outside in [
        "/work/acme",
        "/work/acme-2/api",
        "/work/acme/../api",
        "/WORK/acme/api",
    ] {
        assert_eq!(relative_to(&project, outside), None, "{outside}");
    }
    let project = location(r"C:\Work\acme", "windows");
    assert_eq!(
        relative_to(&project, r"c:\work\ACME\apps\api").as_deref(),
        Some("apps/api")
    );
}

#[cfg(unix)]
mod unix {
    use std::os::unix::fs::symlink;

    use super::*;

    #[test]
    fn a_link_out_of_the_project_is_rejected() {
        let outside = tempfile::tempdir().unwrap();
        make_repository(&outside.path().join("secret"));
        let dir = tempfile::tempdir().unwrap();
        make_repository(dir.path());
        make_repository(&dir.path().join("api"));
        symlink(outside.path().join("secret"), dir.path().join("linked")).unwrap();
        symlink(outside.path(), dir.path().join("parent")).unwrap();
        // Declaring the link as a submodule does not help.
        fs::write(
            dir.path().join(".gitmodules"),
            "[submodule \"a\"]\n\tpath = linked\n[submodule \"b\"]\n\tpath = parent/secret\n",
        )
        .unwrap();
        let location = posix(dir.path());
        assert_eq!(paths(&discover(&location).unwrap()), ["api"]);
        assert!(stays_inside(&location, "api"));
        assert!(!stays_inside(&location, "linked"));
        assert!(!stays_inside(&location, "parent/secret"));
    }

    /// WSL projects are read by the scripts. They must agree with the native
    /// scan, so both run over one folder here.
    #[test]
    fn the_shell_scripts_agree_with_the_native_scan() {
        let outside = tempfile::tempdir().unwrap();
        make_repository(&outside.path().join("secret"));
        let dir = tempfile::tempdir().unwrap();
        make_repository(dir.path());
        for name in [
            "api",
            "apps/web app",
            ".hidden/tool",
            "node_modules/x",
            "a/b/c",
        ] {
            make_repository(&dir.path().join(name));
        }
        git(
            &dir.path().join("api"),
            &["commit", "-q", "--allow-empty", "-m", "x"],
        );
        git(
            &dir.path().join("api"),
            &["worktree", "add", "-q", "../fix"],
        );
        fs::create_dir(dir.path().join("empty")).unwrap();
        symlink(outside.path().join("secret"), dir.path().join("linked")).unwrap();

        for root in [dir.path().to_path_buf(), dir.path().join("empty")] {
            let location = posix(&root);
            let native = scan_native(&root).unwrap();
            let mut shell = scan_with_shell(&location).unwrap();
            assert_eq!(shell.root, native.root);
            assert_eq!(shell.outer, native.outer);
            let mut expected = native.candidates;
            expected.sort_by(|a, b| a.0.cmp(&b.0));
            shell.candidates.sort_by(|a, b| a.0.cmp(&b.0));
            assert_eq!(shell.candidates, expected);
            let mut folders = native.folders;
            folders.sort();
            shell.folders.sort();
            assert_eq!(shell.folders, folders);
        }

        let location = posix(dir.path());
        let names = ["api", "empty", "gone", "linked", "fix"].map(str::to_owned);
        assert_eq!(
            probe_with_shell(&location, "inside", &names).unwrap(),
            probe_inside(&location, &names).unwrap()
        );
        let anywhere = [outside.path().join("secret").to_string_lossy().into_owned()];
        assert_eq!(
            probe_with_shell(&location, "anywhere", &anywhere).unwrap(),
            probe_folders(&location, &anywhere).unwrap()
        );
        assert!(exec_shell_script(&location, "exit 3", &[]).is_err());
    }
}
