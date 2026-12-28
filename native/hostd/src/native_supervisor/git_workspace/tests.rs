#[test]
fn lexical_normalize_preserves_windows_roots() {
    assert_eq!(super::lexical_normalize(r"C:\"), "C:/");
    assert_eq!(super::lexical_normalize(r"C:\folder\.."), "C:/");
    assert_eq!(
        super::lexical_normalize(r"\\server\share\folder"),
        "//server/share/folder"
    );
    assert_eq!(
        super::lexical_normalize(r"\\server\share\.."),
        "//server/share"
    );
    assert_eq!(super::lexical_normalize(r"\\?\C:\folder"), "//?/C:/folder");
    assert_eq!(super::lexical_normalize("/a/../b"), "/b");
}

use super::*;
use crate::events::BusMessage;
use tempfile::TempDir;

fn posix_loc(path: &Path) -> Value {
    json!({ "kind": "posix", "path": path.to_string_lossy() })
}

/// Ends a wait for an update that was lost. One status runs several Git
/// commands, which queue behind every other test's, so its time says nothing.
const HANG_GUARD: Duration = Duration::from_secs(60);

fn init_git_repo(dir: &Path) {
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git command failed to spawn");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init", "-b", "main"]);
    run(&["config", "user.name", "Test User"]);
    run(&["config", "user.email", "test@example.com"]);
    run(&["config", "core.autocrlf", "false"]);
    fs::write(dir.join("README.md"), "# Hello\n").unwrap();
    run(&["add", "."]);
    run(&["commit", "-m", "initial commit"]);
}

fn make_service(base: &Path) -> (GitWorkspaceService, Arc<EventBus>) {
    let bus = Arc::new(EventBus::new());
    let svc = GitWorkspaceService::new(base.to_path_buf(), Arc::clone(&bus), |_| Ok(()));
    (svc, bus)
}

#[test]
fn oversized_git_batch_falls_back_before_writing_a_frame() {
    let batch = |path: &str| json!({"kind":"statusBatch","paths":[path]});
    let envelope = HelperDaemon::request_line(batch(""), 1).unwrap();
    let boundary = "a".repeat(GIT_HELPER_MAX_LINE_BYTES - envelope.len());
    let line = HelperDaemon::request_line(batch(&boundary), 1).unwrap();
    assert_eq!(line.len(), GIT_HELPER_MAX_LINE_BYTES);
    assert!(line.ends_with('\n'));
    assert!(HelperDaemon::request_line(batch(&boundary), 10).is_none());
}

#[test]
fn worktree_status_batch_queries_once_and_falls_back_per_missing_path() {
    let tmp = TempDir::new().unwrap();
    let (svc, _) = make_service(tmp.path());
    let paths = ["one", "two", "one", "three", "four"].map(str::to_owned);
    let mut fallbacks = Vec::new();
    let statuses = collect_worktree_status_batch(
        &paths,
        |paths, concurrency| {
            assert_eq!(paths, ["one", "two", "three", "four"]);
            assert_eq!(concurrency, 4);
            Ok(Some(json!({"statuses": {
                "one": {"isRepo": false},
                "two": {"isRepo": true}
            }})))
        },
        |_, entry| {
            let location = ProjectLocation::Posix {
                path: tmp.path().to_string_lossy().into_owned(),
                remote_server_id: None,
            };
            svc.decode_helper_status(&location, "summary", entry)
        },
        |path| {
            fallbacks.push(path.to_owned());
            if path == "four" {
                return Err("temporary failure".to_owned());
            }
            let mut status = non_repo_summary_status();
            status.branch = path.to_owned();
            Ok(status)
        },
    )
    .unwrap();
    assert_eq!(fallbacks, ["two", "three", "four"]);
    assert_eq!(statuses.len(), 3);
    assert_eq!(statuses["one"]["isRepo"], false);
    assert_eq!(statuses["two"]["branch"], "two");
    assert_eq!(statuses["three"]["branch"], "three");
    svc.clean_shutdown();
}

#[test]
fn worktree_status_batch_propagates_admission_errors() {
    let paths = ["one".to_owned(), "two".to_owned()];
    let query_error = "git_admission_queue_full: test".to_owned();
    let result = collect_worktree_status_batch(
        &paths,
        |_, _| Err(query_error.clone()),
        |_, _| None,
        |_| unreachable!(),
    );
    assert_eq!(result.unwrap_err(), query_error);
    let result = collect_worktree_status_batch(
        &paths,
        |_, _| Ok(None),
        |_, _| None,
        |_| Err(query_error.clone()),
    );
    assert_eq!(result.unwrap_err(), query_error);
}

#[test]
fn handles_all_declared_methods() {
    let tmp = TempDir::new().unwrap();
    let (svc, _) = make_service(tmp.path());
    for method in HANDLED_METHODS {
        assert!(
            svc.handles_method(method),
            "missing handles_method for {method}"
        );
    }
    assert!(!svc.handles_method("unknownNonexistentMethod"));
    let err = svc
        .dispatch("unknownNonexistentMethod", &json!({}))
        .unwrap_err();
    assert!(err.contains("Unsupported"));
    svc.clean_shutdown();
}

#[test]
fn status_stage_commit_and_diff_lifecycle() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, _) = make_service(tmp.path());
    let loc = posix_loc(&repo);

    fs::write(repo.join("README.md"), "# Hello\nline2\n").unwrap();
    fs::write(repo.join("notes.txt"), "alpha\nbeta\n").unwrap();

    let status = svc
        .dispatch("getGitStatus", &json!({ "projectLocation": loc }))
        .unwrap();
    assert_eq!(status["isRepo"], json!(true));
    assert_eq!(status["branch"], json!("main"));
    assert_eq!(status["staged"].as_array().unwrap().len(), 0);
    assert_eq!(status["unstaged"].as_array().unwrap().len(), 2);

    let diff = svc
        .dispatch(
            "getGitDiff",
            &json!({ "projectLocation": loc, "filePath": "README.md", "staged": false }),
        )
        .unwrap();
    assert!(diff["diff"].as_str().unwrap().contains("+line2"));

    let untracked_diff = svc
        .dispatch(
            "getGitDiff",
            &json!({ "projectLocation": loc, "filePath": "notes.txt", "staged": false }),
        )
        .unwrap();
    assert!(untracked_diff["diff"].as_str().unwrap().contains("+alpha"));
    let batch = svc
        .dispatch(
            "getGitDiffBatch",
            &json!({"projectLocation":loc, "untrackedPaths":["notes.txt"]}),
        )
        .unwrap();
    assert_eq!(batch["unstaged"]["README.md"], diff["diff"]);
    assert_eq!(batch["unstaged"]["notes.txt"], untracked_diff["diff"]);
    assert_eq!(batch["staged"], json!({}));

    svc.dispatch(
        "gitStagePaths",
        &json!({ "projectLocation": loc, "filePaths": ["README.md", "notes.txt"] }),
    )
    .unwrap();

    let staged_status = svc
        .dispatch("getGitStatus", &json!({ "projectLocation": loc }))
        .unwrap();
    assert_eq!(staged_status["staged"].as_array().unwrap().len(), 2);
    assert_eq!(staged_status["unstaged"].as_array().unwrap().len(), 0);
    let staged_batch = svc
        .dispatch("getGitDiffBatch", &json!({"projectLocation":loc}))
        .unwrap();
    assert_eq!(staged_batch["staged"]["README.md"], diff["diff"]);
    assert!(
        staged_batch["staged"]["notes.txt"]
            .as_str()
            .unwrap()
            .contains("+alpha")
    );
    assert_eq!(staged_batch["unstaged"], json!({}));

    let commit = svc
        .dispatch(
            "gitCommit",
            &json!({ "projectLocation": loc, "message": "add notes" }),
        )
        .unwrap();
    assert!(!commit["hash"].as_str().unwrap().is_empty());
    assert_eq!(commit["message"], json!("add notes"));

    let log = svc
        .dispatch(
            "gitGetLog",
            &json!({ "projectLocation": loc, "maxCount": 5 }),
        )
        .unwrap();
    assert_eq!(log["commits"].as_array().unwrap().len(), 2);
    svc.clean_shutdown();
}

#[test]
fn branch_switch_list_and_delete() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, _) = make_service(tmp.path());
    let loc = posix_loc(&repo);

    let sw = svc
        .dispatch(
            "gitSwitchBranch",
            &json!({ "projectLocation": loc, "branch": "feat/demo", "createNew": true }),
        )
        .unwrap();
    assert_eq!(sw["branch"], json!("feat/demo"));
    assert_eq!(sw["created"], json!(true));

    let listed = svc
        .dispatch("gitListBranches", &json!({ "projectLocation": loc }))
        .unwrap();
    assert_eq!(listed["current"], json!("feat/demo"));
    let names: Vec<&str> = listed["branches"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|b| b["name"].as_str())
        .collect();
    assert!(names.contains(&"main"));
    assert!(names.contains(&"feat/demo"));

    svc.dispatch(
        "gitSwitchBranch",
        &json!({ "projectLocation": loc, "branch": "main", "createNew": false }),
    )
    .unwrap();
    svc.dispatch(
        "gitDeleteBranch",
        &json!({ "projectLocation": loc, "branch": "feat/demo", "force": false }),
    )
    .unwrap();

    let after = svc
        .dispatch("gitListBranches", &json!({ "projectLocation": loc }))
        .unwrap();
    let after_names: Vec<&str> = after["branches"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|b| b["name"].as_str())
        .collect();
    assert!(!after_names.contains(&"feat/demo"));
    svc.clean_shutdown();
}

#[test]
fn switching_can_take_a_branch_from_another_worktree() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let git = |dir: &Path, args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {out:?}");
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };
    let head = |dir: &Path| git(dir, &["branch", "--show-current"]);
    let tree = tmp.path().join("tree");
    let tree_arg = tree.to_str().unwrap();
    git(&repo, &["worktree", "add", "-b", "held", tree_arg]);
    fs::write(tree.join("README.md"), "held\n").unwrap();
    git(&tree, &["commit", "-am", "held"]);
    fs::write(tree.join("draft.txt"), "unsaved\n").unwrap();
    let (svc, _) = make_service(tmp.path());
    let switch = |detach: bool| {
        let mut payload = json!({ "projectLocation": posix_loc(&repo), "branch": "held" });
        if detach {
            payload["detachOtherWorktree"] = json!(true);
        }
        svc.dispatch("gitSwitchBranch", &payload)
    };

    // Unless asked to, as by an older client, Git's refusal stands.
    assert!(switch(false).is_err());
    assert_eq!(head(&tree), "held");

    // A switch that fails gives the branch back.
    fs::write(repo.join("README.md"), "local edit\n").unwrap();
    assert!(switch(true).is_err());
    assert_eq!(
        (head(&repo), head(&tree)),
        ("main".to_owned(), "held".to_owned())
    );
    git(&repo, &["checkout", "--", "README.md"]);

    assert_eq!(switch(true).unwrap()["branch"], json!("held"));
    assert_eq!(
        (head(&repo), head(&tree)),
        ("held".to_owned(), String::new())
    );
    assert!(tree.join("draft.txt").exists());

    // A worktree in the middle of a merge cannot be detached and keeps its branch.
    git(&repo, &["switch", "main"]);
    git(&tree, &["switch", "held"]);
    git(&repo, &["commit", "--allow-empty", "-m", "main moves"]);
    git(&tree, &["merge", "--no-commit", "--no-ff", "main"]);
    assert!(switch(true).is_err());
    assert_eq!(
        (head(&repo), head(&tree)),
        ("main".to_owned(), "held".to_owned())
    );
    git(&tree, &["merge", "--abort"]);

    // A worktree folder deleted by hand does not keep its branch.
    fs::remove_dir_all(&tree).unwrap();
    switch(true).unwrap();
    assert_eq!(head(&repo), "held");
    svc.clean_shutdown();
}

#[test]
fn worktrees_add_list_source_batch_and_remove() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, _) = make_service(tmp.path());
    let loc = posix_loc(&repo);

    let added = svc
        .dispatch(
            "gitAddWorktree",
            &json!({
                "projectLocation": loc,
                "branch": "wt-feature",
                "createBranch": true,
                "startPoint": "main",
            }),
        )
        .unwrap();
    let wt_path = added["path"].as_str().unwrap().to_owned();
    assert!(Path::new(&wt_path).is_dir());

    let listed = svc
        .dispatch("gitListWorktrees", &json!({ "projectLocation": loc }))
        .unwrap();
    let wts = listed["worktrees"].as_array().unwrap();
    assert_eq!(wts.len(), 2);
    assert!(wts.iter().any(|w| w["branch"] == json!("wt-feature")));

    let src = svc
        .dispatch(
            "gitGetWorktreeSourceBranch",
            &json!({ "projectLocation": loc, "branch": "wt-feature" }),
        )
        .unwrap();
    assert_eq!(src["sourceBranch"], json!("main"));

    let batch = svc
        .dispatch(
            "gitWorktreeStatusBatch",
            &json!({
                "projectLocation": loc,
                "worktreePaths": [wt_path, "/nonexistent/worktree"],
                "detail": "summary",
            }),
        )
        .unwrap();
    assert!(batch["statuses"][&wt_path]["isRepo"].as_bool().unwrap());

    svc.dispatch(
        "gitRemoveWorktree",
        &json!({
            "projectLocation": loc,
            "path": wt_path,
            "force": true,
            "deleteBranch": true,
        }),
    )
    .unwrap();

    let listed_after = svc
        .dispatch("gitListWorktrees", &json!({ "projectLocation": loc }))
        .unwrap();
    assert_eq!(listed_after["worktrees"].as_array().unwrap().len(), 1);
    assert!(!Path::new(&wt_path).exists());

    fs::create_dir(&wt_path).unwrap();
    let unrelated = Path::new(&wt_path).join("unrelated");
    fs::write(&unrelated, "keep").unwrap();
    assert!(
        svc.dispatch(
            "gitRemoveWorktree",
            &json!({ "projectLocation": loc, "path": wt_path, "force": true }),
        )
        .is_err()
    );
    assert_eq!(fs::read_to_string(unrelated).unwrap(), "keep");
    svc.clean_shutdown();
}

#[cfg(windows)]
#[test]
fn worktree_removal_stops_only_owned_terminals_before_git() {
    use super::super::execd_client::{ExecdClient, ExecdClientConfig, ExecdStartParams};
    use super::super::terminal::{ProjectLocation as TerminalLocation, TerminalAndCoreService};

    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    init_git_repo(&repo);
    let bus = Arc::new(EventBus::new());
    let execd = Arc::new(ExecdClient::new(ExecdClientConfig::direct_only(tmp.path())).unwrap());
    let terminals = Arc::new(TerminalAndCoreService::new(
        Arc::clone(&execd),
        Arc::clone(&bus),
        None,
        None,
    ));
    let svc = GitWorkspaceService::new(tmp.path().to_owned(), bus, {
        let terminals = Arc::clone(&terminals);
        move |path| {
            assert!(Path::new(path).join(".git").is_file());
            terminals.close_worktree_terminals(path)
        }
    });
    let loc = json!({ "kind": "windows", "path": repo });
    let added = svc.dispatch("gitAddWorktree", &json!({
        "projectLocation": loc, "branch": "owned", "createBranch": true, "startPoint": "main",
    })).unwrap();
    let path = added["path"].as_str().unwrap();
    for (id, cwd) in [("owned", path), ("other", repo.to_str().unwrap())] {
        let mut params = ExecdStartParams::new(id, "cmd.exe", cwd);
        params.args = vec!["/d".into(), "/q".into()];
        terminals
            .start_thread_terminal(
                id,
                params,
                Some(TerminalLocation::Windows {
                    path: cwd.to_owned(),
                    remote_server_id: None,
                }),
                None,
            )
            .unwrap();
        assert!(!execd.thread_scopes_clear(id));
    }
    let mut remove =
        json!({ "projectLocation": loc, "path": path, "force": true, "expectedBranch": "wrong" });
    assert!(svc.dispatch("gitRemoveWorktree", &remove).is_err());
    assert!(!execd.thread_scopes_clear("owned"));
    remove["expectedBranch"] = json!("owned");
    svc.dispatch("gitRemoveWorktree", &remove).unwrap();
    assert!(!Path::new(path).exists());
    assert!(execd.thread_scopes_clear("owned"));
    assert!(!execd.thread_scopes_clear("other"));
    terminals.clean_shutdown();
    svc.clean_shutdown();
}

#[cfg(windows)]
#[test]
fn worktree_removal_skips_reused_paths_after_restart() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().join(PENDING_WORKTREE_REMOVALS);
    fs::create_dir(&root).unwrap();
    for name in ["replacement", "new-checkout", "original"] {
        let path = tmp.path().join(name);
        fs::create_dir(&path).unwrap();
        let id = directory_identity(&path).unwrap();
        fs::write(
            root.join(format!("{name}.json")),
            serde_json::to_vec(&(&path, id)).unwrap(),
        )
        .unwrap();
        if name == "replacement" {
            fs::rename(&path, tmp.path().join("old")).unwrap();
            fs::create_dir(&path).unwrap();
        } else if name == "new-checkout" {
            fs::write(path.join(".git"), "new").unwrap();
        }
        fs::write(path.join("data"), "keep").unwrap();
    }
    assert!(!GitWorkspaceService::retry_worktree_removals(&root));
    assert!(tmp.path().join("replacement/data").exists());
    assert!(tmp.path().join("new-checkout/data").exists());
    assert!(!tmp.path().join("original").exists());
    assert_eq!(fs::read_dir(root).unwrap().count(), 0);
}

#[cfg(windows)]
#[test]
fn worktree_removal_cleans_dangling_skill_junctions() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, _) = make_service(tmp.path());
    let loc = json!({ "kind": "windows", "path": repo });
    let added = svc.dispatch("gitAddWorktree", &json!({
        "projectLocation": loc, "branch": "skills", "createBranch": true, "startPoint": "main",
    })).unwrap();
    let path = PathBuf::from(added["path"].as_str().unwrap());
    let skills = path.join(".factory/skills");
    fs::create_dir_all(&skills).unwrap();
    for name in ["dangling", "live"] {
        let target = tmp.path().join(name);
        fs::create_dir(&target).unwrap();
        assert!(
            Command::new("cmd.exe")
                .current_dir(&skills)
                .args(["/d", "/c", "mklink", "/J", name])
                .arg(&target)
                .output()
                .unwrap()
                .status
                .success()
        );
        if name == "dangling" {
            fs::remove_dir(&target).unwrap();
        } else {
            fs::write(target.join("sentinel"), "keep").unwrap();
        }
    }
    svc.watcher
        .watch_worktrees("project", vec![path.to_string_lossy().into_owned()]);
    svc.dispatch(
        "gitRemoveWorktree",
        &json!({
            "projectLocation": loc, "path": path, "force": true,
        }),
    )
    .unwrap();
    assert!(!path.exists());
    assert_eq!(
        fs::read_to_string(tmp.path().join("live/sentinel")).unwrap(),
        "keep"
    );
    svc.clean_shutdown();
}

#[cfg(windows)]
#[test]
fn worktree_removal_handles_locked_files_in_one_request() {
    use std::os::windows::fs::OpenOptionsExt;

    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, _) = make_service(tmp.path());
    let loc = json!({ "kind": "windows", "path": repo });
    for branch in ["temporary-lock", "persistent-lock", "host-restart"] {
        let added = svc.dispatch(
            "gitAddWorktree",
            &json!({ "projectLocation": loc, "branch": branch, "createBranch": true, "startPoint": "main" }),
        ).unwrap();
        let path = PathBuf::from(added["path"].as_str().unwrap());
        let lock = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(0)
            .open(path.join("locked.txt"))
            .unwrap();
        let request =
            json!({ "projectLocation": loc, "path": path, "force": true, "deleteBranch": true });
        let remove = || svc.dispatch("gitRemoveWorktree", &request);
        if branch == "temporary-lock" {
            let marker = path.join(".git");
            let release = thread::spawn(move || {
                let start = Instant::now();
                while marker.exists() && start.elapsed() < Duration::from_secs(10) {
                    thread::sleep(Duration::from_millis(10));
                }
                thread::sleep(Duration::from_millis(350));
                drop(lock);
            });
            let result = remove();
            release.join().unwrap();
            result.unwrap();
            assert!(!path.exists());
            let listed = svc
                .dispatch("gitListWorktrees", &json!({ "projectLocation": loc }))
                .unwrap();
            assert_eq!(listed["worktrees"].as_array().unwrap().len(), 1);
        } else {
            remove().unwrap();
            assert!(path.join("locked.txt").exists());
            assert!(
                !svc.branch_exists(&serde_json::from_value(loc.clone()).unwrap(), branch)
                    .unwrap()
            );
            let restarted = (branch == "host-restart").then(|| {
                svc.clean_shutdown();
                make_service(tmp.path()).0
            });
            drop(lock);
            let start = Instant::now();
            while path.exists() && start.elapsed() < Duration::from_secs(10) {
                thread::sleep(Duration::from_millis(50));
            }
            assert!(!path.exists(), "{branch} left the directory behind");
            if let Some(restarted) = restarted {
                restarted.clean_shutdown();
            }
        }
    }
    svc.clean_shutdown();
}

#[test]
fn file_checkpoints_create_finalize_list_and_restore() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, _) = make_service(tmp.path());
    let loc = posix_loc(&repo);

    let c0 = svc
        .dispatch(
            "createFileCheckpoint",
            &json!({
                "threadId": "thread-1",
                "checkpointItemId": "cp-0",
                "projectLocation": loc,
            }),
        )
        .unwrap();
    assert_eq!(c0["checkpoint"]["checkpointItemId"], json!("cp-0"));

    fs::write(repo.join("README.md"), "# Modified\n").unwrap();
    fs::write(repo.join("new_file.txt"), "added\n").unwrap();

    let c1 = svc
        .dispatch(
            "finalizeFileCheckpoint",
            &json!({
                "threadId": "thread-1",
                "checkpointItemId": "cp-1",
                "baseCheckpointItemId": "cp-0",
                "projectLocation": loc,
            }),
        )
        .unwrap();
    let changed = c1["checkpoint"]["changedFiles"].as_array().unwrap();
    assert_eq!(changed.len(), 2);

    let list = svc
        .dispatch(
            "listFileCheckpoints",
            &json!({ "threadId": "thread-1", "projectLocation": loc }),
        )
        .unwrap();
    assert_eq!(list["checkpoints"].as_array().unwrap().len(), 2);
    assert_eq!(list["turns"].as_array().unwrap().len(), 1);

    svc.dispatch(
        "restoreFileCheckpoint",
        &json!({
            "threadId": "thread-1",
            "checkpointItemId": "cp-0",
            "projectLocation": loc,
        }),
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(repo.join("README.md")).unwrap(),
        "# Hello\n"
    );
    assert!(!repo.join("new_file.txt").exists());
    svc.clean_shutdown();
}

#[test]
fn restoring_a_subfolder_project_leaves_the_rest_of_the_repository_alone() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(repo.join("app/src")).unwrap();
    init_git_repo(&repo);
    let git = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(&repo)
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "{args:?}: {out:?}");
        String::from_utf8(out.stdout).unwrap()
    };
    fs::write(repo.join("app/src/kept.txt"), "one\n").unwrap();
    fs::write(repo.join("app/src/removed.txt"), "one\n").unwrap();
    git(&["add", "app"]);
    git(&["commit", "-qm", "app"]);
    let (svc, _) = make_service(tmp.path());
    let app = posix_loc(&repo.join("app"));
    let run = |method: &str, item: &str| {
        svc.dispatch(
            method,
            &json!({ "threadId": "t", "checkpointItemId": item, "projectLocation": app }),
        )
        .unwrap()
    };

    fs::write(repo.join("README.md"), "unsaved work\n").unwrap();
    fs::write(repo.join("outside.txt"), "staged\n").unwrap();
    git(&["add", "outside.txt"]);
    run("createFileCheckpoint", "before");

    fs::write(repo.join("app/src/kept.txt"), "two\n").unwrap();
    fs::remove_file(repo.join("app/src/removed.txt")).unwrap();
    fs::write(repo.join("app/src/added.txt"), "new\n").unwrap();
    git(&["add", "app/src/added.txt"]);
    run("restoreFileCheckpoint", "before");

    let read = |path: &str| {
        fs::read_to_string(repo.join(path))
            .unwrap()
            .replace('\r', "")
    };
    assert_eq!(read("README.md"), "unsaved work\n");
    assert_eq!(read("outside.txt"), "staged\n");
    assert_eq!(
        git(&["diff", "--cached", "--name-only"]).trim(),
        "outside.txt"
    );
    assert_eq!(read("app/src/kept.txt"), "one\n");
    assert_eq!(read("app/src/removed.txt"), "one\n");
    assert!(!repo.join("app/src/added.txt").exists());

    // A merge that stopped on files the checkpoint does not have.
    git(&["reset", "-q", "--hard"]);
    let branch = git(&["branch", "--show-current"]);
    git(&["switch", "-qc", "theirs"]);
    for side in ["theirs", "ours"] {
        if side == "ours" {
            git(&["switch", "-q", branch.trim()]);
        }
        fs::write(repo.join("app/both.txt"), side).unwrap();
        fs::write(repo.join("both.txt"), side).unwrap();
        git(&["add", "."]);
        git(&["commit", "-qm", side]);
    }
    let merge = Command::new("git")
        .current_dir(&repo)
        .args(["merge", "-q", "theirs"])
        .output()
        .unwrap();
    assert!(!merge.status.success(), "both sides added the files");
    let outside = git(&["ls-files", "--unmerged", "both.txt"]);
    run("restoreFileCheckpoint", "before");
    assert!(!repo.join("app/both.txt").exists());
    assert_eq!(read("app/src/kept.txt"), "one\n");
    assert_eq!(git(&["ls-files", "--unmerged"]), outside);
    git(&["merge", "--abort"]);
    fs::write(repo.join("README.md"), "unsaved work\n").unwrap();

    // A checkpoint taken while the project folder had no files.
    fs::remove_dir_all(repo.join("app/src")).unwrap();
    run("createFileCheckpoint", "empty");
    fs::create_dir_all(repo.join("app/src")).unwrap();
    fs::write(repo.join("app/src/kept.txt"), "one\n").unwrap();
    run("restoreFileCheckpoint", "empty");
    assert!(!repo.join("app/src/kept.txt").exists());
    assert_eq!(read("README.md"), "unsaved work\n");
    svc.clean_shutdown();
}

#[test]
fn git_stage_and_revert_treat_file_paths_literally() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    fs::write(repo.join("file[1].txt"), "one").unwrap();
    fs::write(repo.join("file1.txt"), "two").unwrap();
    let (svc, _) = make_service(tmp.path());
    let payload = json!({ "projectLocation": posix_loc(&repo), "filePath": "file[1].txt" });
    let tracked = || {
        Command::new("git")
            .current_dir(&repo)
            .args(["ls-files", "-z"])
            .output()
            .unwrap()
            .stdout
    };
    svc.handle_git_stage(&payload).unwrap();
    assert_eq!(tracked(), b"README.md\0file[1].txt\0");
    svc.handle_git_stage(&json!({
        "projectLocation": posix_loc(&repo), "filePath": "file1.txt"
    }))
    .unwrap();
    svc.handle_git_unstage(&payload).unwrap();
    assert_eq!(tracked(), b"README.md\0file1.txt\0");
    svc.handle_git_revert(&payload).unwrap();
    assert!(!repo.join("file[1].txt").exists());
    assert_eq!(fs::read_to_string(repo.join("file1.txt")).unwrap(), "two");
    fs::write(repo.join("é🦀.txt"), "unicode").unwrap();
    svc.handle_git_revert(&json!({
        "projectLocation": posix_loc(&repo), "filePath": "é🦀.txt"
    }))
    .unwrap();
    assert!(!repo.join("é🦀.txt").exists());
    svc.clean_shutdown();
}

#[test]
fn git_search_lists_unmerged_paths_once() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    fs::write(repo.join("conflict.txt"), "conflict").unwrap();
    let hash = Command::new("git")
        .current_dir(&repo)
        .args(["hash-object", "-w", "conflict.txt"])
        .output()
        .unwrap();
    assert!(hash.status.success());
    let hash = String::from_utf8(hash.stdout).unwrap();
    let mut index = Command::new("git")
        .current_dir(&repo)
        .args(["update-index", "--index-info"])
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    for stage in 1..=3 {
        writeln!(
            index.stdin.as_mut().unwrap(),
            "100644 {} {stage}\tconflict.txt",
            hash.trim()
        )
        .unwrap();
    }
    drop(index.stdin.take());
    assert!(index.wait().unwrap().success());
    let (svc, _) = make_service(tmp.path());
    let loc: ProjectLocation = serde_json::from_value(posix_loc(&repo)).unwrap();
    let files = svc.build_file_search_index(&loc, true, &[]);
    let tree = svc.build_tree_search_index(&loc, true, &[]);
    assert_eq!(
        files
            .iter()
            .filter(|entry| entry.path == "conflict.txt")
            .count(),
        1
    );
    assert_eq!(
        tree.iter()
            .filter(|entry| entry.path == "conflict.txt")
            .count(),
        1
    );
    svc.clean_shutdown();
}

#[test]
fn git_search_preserves_quoted_paths_and_filters_before_indexing() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(repo.join("dir/sub")).unwrap();
    init_git_repo(&repo);
    fs::write(repo.join("dir/sub/keep.rs"), "").unwrap();
    fs::write(repo.join("dir/sub/omit.txt"), "").unwrap();
    #[cfg(unix)]
    {
        fs::write(repo.join("dir/sub/with\nline.rs"), "").unwrap();
        fs::write(repo.join(r"dir/sub\keep.rs"), "").unwrap();
    }
    let (svc, _) = make_service(tmp.path());
    let loc: ProjectLocation = serde_json::from_value(posix_loc(&repo)).unwrap();
    let files = svc.build_file_search_index(&loc, true, &["**/*.txt".to_owned()]);
    assert_eq!(
        files
            .iter()
            .filter(|entry| entry.path == "dir/sub/keep.rs")
            .count(),
        1
    );
    assert!(!files.iter().any(|entry| entry.path.ends_with(".txt")));
    assert_eq!(
        files.iter().filter(|entry| entry.path == "dir/sub").count(),
        1
    );
    #[cfg(unix)]
    {
        assert!(
            files
                .iter()
                .any(|entry| entry.path == "dir/sub/with\nline.rs")
        );
        let tree = svc.build_tree_search_index(&loc, true, &[]);
        assert_eq!(
            tree.iter()
                .filter(|entry| entry.path == "dir/sub/keep.rs")
                .count(),
            1
        );
        assert!(
            tree.iter()
                .any(|entry| entry.path == "dir/sub/with\nline.rs")
        );
    }
    svc.clean_shutdown();
}

#[test]
fn search_ranks_unicode_paths_by_utf16_length_before_truncating() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    for name in ["xabc.rs", "xéé.rs", "x🦀.rs"] {
        fs::write(repo.join(name), "").unwrap();
    }
    let (svc, _) = make_service(tmp.path());
    for command in ["searchProjectFiles", "searchProjectTree"] {
        let result = svc
            .dispatch(
                command,
                &json!({
                    "projectLocation": posix_loc(&repo), "query": "X", "limit": 2
                }),
            )
            .unwrap();
        let paths: Vec<_> = result["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["path"].as_str().unwrap())
            .collect();
        assert_eq!(paths, ["xéé.rs", "x🦀.rs"], "{command}");
    }
    svc.clean_shutdown();
}

#[test]
fn compact_search_entries_preserve_file_and_directory_wire_shape() {
    for (path, name, is_dir, kind) in [
        ("src/é/🦀.rs", "🦀.rs", false, "file"),
        ("src/é", "é", true, "directory"),
        ("README", "README", false, "file"),
    ] {
        assert_eq!(
            json!(FileEntry::new(path.into(), is_dir)),
            json!({"path":path,"name":name,"type":kind})
        );
    }
}

#[test]
fn natural_path_order_preserves_numeric_runs_and_unicode_boundaries() {
    use std::cmp::Ordering::{Equal, Less};
    for (a, b, expected) in [
        ("src/A2", "SRC/a2", Equal),
        ("src/A02", "src/a2", Less),
        ("00", "0", Less),
        ("a99999999999999999999", "a100000000000000000000", Less),
        ("x2/É10", "X2/é11", Less),
        ("K1", "K1", Equal),
        ("🦀0", "🦀0x", Less),
    ] {
        assert_eq!(natural_cmp_ignore_case(a, b), expected);
        assert_eq!(natural_cmp_ignore_case(b, a), expected.reverse());
    }
}

#[test]
fn bounded_file_ranking_preserves_categories_and_natural_order() {
    let entries: Vec<_> = ["a/x", "bx", "X", "x/other", "x3", "x2", "x10", "xÉ/a"]
        .into_iter()
        .map(|path| FileEntry::new(path.into(), path == "X"))
        .collect();
    let expected = ["x2", "x3", "a/x", "x10", "X", "bx", "xÉ/a", "x/other"];
    for limit in 1..=entries.len() {
        let ranked = rank_file_entries(&entries, "X", limit);
        assert_eq!(
            ranked
                .iter()
                .map(|entry| entry.path.as_str())
                .collect::<Vec<_>>(),
            expected[..limit]
        );
    }
}

#[test]
fn empty_search_orders_the_entire_page_without_losing_later_matches() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    for i in 0..=MAX_FILE_SEARCH_RESULTS {
        fs::write(repo.join(format!("file{i}")), "").unwrap();
    }
    let (svc, _) = make_service(tmp.path());
    let loc: ProjectLocation = serde_json::from_value(posix_loc(&repo)).unwrap();
    let entries = svc.build_file_search_index(&loc, true, &[]);
    for (i, entry) in entries.iter().take(MAX_FILE_SEARCH_RESULTS).enumerate() {
        assert_eq!(entry.path, format!("file{i}"));
    }
    let last = format!("file{MAX_FILE_SEARCH_RESULTS}");
    assert_eq!(rank_file_entries(&entries, &last, 1)[0].path, last);
    svc.clean_shutdown();
}

#[test]
fn invalidation_during_search_does_not_cache_stale_results() {
    let search = SearchCaches::new();
    let files = SearchIndexCache::get_or_build(&search.files, "project|files".into(), || {
        search.invalidate_prefix("project|");
        vec![FileEntry::new("gone.rs".into(), false)]
    });
    assert_eq!(files.len(), 1);
    assert!(search.files.lock().unwrap().get("project|files").is_none());
}

#[test]
fn concurrent_cold_searches_share_one_build() {
    let cache = Mutex::new(SearchIndexCache::<u8>::new(Duration::from_secs(60)));
    let key = "project|files".to_owned();
    // Another caller finished scanning, but has yet to publish the shared result.
    let first = Arc::new(OnceLock::new());
    cache
        .lock()
        .unwrap()
        .in_flight
        .insert(key.clone(), Arc::downgrade(&first));
    let snapshot = first.get_or_init(|| Arc::from([1_u8]));
    let second =
        SearchIndexCache::get_or_build(&cache, key.clone(), || panic!("duplicate search build"));
    assert!(Arc::ptr_eq(snapshot, &second));
    let mut index = cache.lock().unwrap();
    assert!(index.in_flight.is_empty());
    assert!(Arc::ptr_eq(snapshot, &index.get(&key).unwrap()));
}

#[test]
fn search_snapshots_share_storage_and_survive_invalidation() {
    let mut cache = SearchIndexCache::new(Duration::from_secs(60));
    let snapshot: Arc<[FileEntry]> = vec![FileEntry::new("src/a.rs".into(), false)].into();
    cache.insert("project|files".to_owned(), Arc::clone(&snapshot));
    let Some(hit) = cache.get("project|files") else {
        panic!("missing cached snapshot");
    };
    assert!(Arc::ptr_eq(&snapshot, &hit));
    cache.invalidate_prefix("project|");
    assert!(cache.get("project|files").is_none());
    assert_eq!(hit[0].path, "src/a.rs");
}

#[test]
fn ranked_selection_matches_stable_full_sort() {
    let scored: Vec<(usize, usize)> = (0..1000).map(|index| (index % 7, index)).collect();
    let compare =
        |a: &(usize, usize), b: &(usize, usize)| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1));
    let mut expected = scored.clone();
    expected.sort_by(compare);
    for limit in [0, 1, 50, 200, 1000, 1001] {
        let mut selected = scored.clone();
        select_ranked(&mut selected, limit, compare);
        assert_eq!(selected, expected[..limit.min(expected.len())]);
    }
}

#[test]
#[ignore = "opt-in synthetic 100k-entry snapshot acquisition benchmark"]
fn benchmark_search_snapshot_acquisition() {
    let entries: Vec<FileEntry> = (0..100_000)
        .map(|index| FileEntry::new(format!("src/group{}/file{index}.rs", index / 100), false))
        .collect();
    let snapshot: Arc<[FileEntry]> = entries.clone().into();
    let start = Instant::now();
    for _ in 0..20 {
        drop(std::hint::black_box(entries.clone()));
    }
    let deep_clone = start.elapsed();
    let start = Instant::now();
    for _ in 0..20 {
        drop(std::hint::black_box(Arc::clone(&snapshot)));
    }
    let shared = start.elapsed();
    eprintln!("20 acquisitions of 100k entries: deep clone {deep_clone:?}, shared {shared:?}");
}

#[test]
fn concurrent_editor_saves_share_a_baseline_across_hard_links() {
    let tmp = TempDir::new().unwrap();
    let file = tmp.path().join("shared.txt");
    let alias = tmp.path().join("alias.txt");
    fs::write(&file, "original content").unwrap();
    fs::hard_link(&file, &alias).unwrap();
    fs::File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(UNIX_EPOCH + Duration::from_secs(946684800))
        .unwrap();
    let baseline = metadata_mtime_ms(&fs::metadata(&file).unwrap());
    let (first, _) = make_service(tmp.path());
    let (second, _) = make_service(tmp.path());
    let barrier = std::sync::Barrier::new(2);
    let (a, b) = thread::scope(|scope| {
        let a = scope.spawn(|| {
            barrier.wait();
            first.write_editor_file_native(&file, "A", baseline, None)
        });
        barrier.wait();
        let b = second.write_editor_file_native(&alias, "B", baseline, None);
        (a.join().unwrap(), b)
    });
    let (winner, loser) = if a.is_ok() { ("A", b) } else { ("B", a) };
    assert_eq!(loser.unwrap_err(), FILE_SAVE_CONFLICT_MESSAGE);
    assert_eq!(fs::read_to_string(&file).unwrap(), winner);
    let refreshed = metadata_mtime_ms(&fs::metadata(&alias).unwrap());
    second
        .write_editor_file_native(&alias, "retry", refreshed, None)
        .unwrap();
    assert_eq!(fs::read_to_string(&file).unwrap(), "retry");
    first.clean_shutdown();
    second.clean_shutdown();
}

#[test]
fn project_tree_search_write_read_and_traversal_rejection() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(repo.join("src")).unwrap();
    init_git_repo(&repo);
    fs::write(repo.join("src/main.rs"), "fn main() {}\n").unwrap();
    let (svc, _) = make_service(tmp.path());
    let loc = posix_loc(&repo);

    // Traversal rejection
    assert!(
        svc.dispatch(
            "listProjectTree",
            &json!({ "projectLocation": loc, "directoryPath": "../outside" }),
        )
        .is_err()
    );
    assert!(
        svc.dispatch(
            "readProjectFile",
            &json!({ "projectLocation": loc, "path": "../../etc/passwd" }),
        )
        .is_err()
    );
    assert!(
        svc.dispatch(
            "createProjectEntry",
            &json!({ "projectLocation": loc, "path": "../escape.txt", "type": "file" }),
        )
        .is_err()
    );

    let tree = svc
        .dispatch(
            "listProjectTree",
            &json!({ "projectLocation": loc, "directoryPath": "" }),
        )
        .unwrap();
    let names: Vec<&str> = tree["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["name"].as_str())
        .collect();
    assert!(names.contains(&"src"));
    assert!(names.contains(&"README.md"));
    assert!(!names.contains(&".git"));

    svc.dispatch(
        "createProjectEntry",
        &json!({ "projectLocation": loc, "path": "src/lib.rs", "type": "file" }),
    )
    .unwrap();
    let read_res = svc
        .dispatch(
            "readProjectFile",
            &json!({ "projectLocation": loc, "path": "src/lib.rs" }),
        )
        .unwrap();
    assert_eq!(read_res["status"], json!("ready"));
    let mtime = read_res["modifiedAtMs"].as_f64().unwrap();

    let write_res = svc
        .dispatch(
            "writeProjectFile",
            &json!({
                "projectLocation": loc,
                "path": "src/lib.rs",
                "content": "pub fn hi() {}\n",
                "baseModifiedAtMs": mtime,
            }),
        )
        .unwrap();
    assert!(write_res["modifiedAtMs"].as_f64().unwrap() >= 0.0);

    // Stale mtime conflict check
    let stale_err = svc
        .dispatch(
            "writeProjectFile",
            &json!({
                "projectLocation": loc,
                "path": "src/lib.rs",
                "content": "overwrite",
                "baseModifiedAtMs": 1.0,
            }),
        )
        .unwrap_err();
    assert_eq!(stale_err, FILE_SAVE_CONFLICT_MESSAGE);

    let search = svc
        .dispatch(
            "searchProjectTree",
            &json!({ "projectLocation": loc, "query": "lib", "limit": 10 }),
        )
        .unwrap();
    assert!(
        search["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["path"] == json!("src/lib.rs"))
    );

    let files_search = svc
        .dispatch(
            "searchProjectFiles",
            &json!({ "projectLocation": loc, "query": "main", "limit": 10 }),
        )
        .unwrap();
    assert!(
        files_search["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["path"] == json!("src/main.rs"))
    );

    let setup = svc
        .dispatch("detectSetupScript", &json!({ "projectLocation": loc }))
        .unwrap();
    assert_eq!(setup, json!({}));
    fs::write(repo.join("Cargo.lock"), "").unwrap();
    let setup_cargo = svc
        .dispatch("detectSetupScript", &json!({ "projectLocation": loc }))
        .unwrap();
    assert_eq!(setup_cargo["setupScript"], json!("cargo fetch"));
    svc.clean_shutdown();
}

#[test]
fn packaged_host_finds_sibling_helpers_only_in_the_installed_layout() {
    let Some(target) = git_helper_target_id() else {
        return;
    };
    let root = TempDir::new().unwrap();
    let resources = root.path().join("release").join("resources");
    let binary = Path::new(target).join("poracode-hostd");
    assert_eq!(
        packaged_wsl_helpers(&resources.join("hostd").join(&binary)),
        Some(resources.join("wsl-helpers"))
    );
    assert!(packaged_wsl_helpers(&resources.join("other").join(&binary)).is_none());
    let bundle = root.path().join("Poracode Nightly.app/Contents/Resources");
    assert_eq!(
        packaged_wsl_helpers(&bundle.join("hostd").join(&binary)),
        cfg!(target_os = "macos").then(|| bundle.join("wsl-helpers"))
    );
    assert!(packaged_wsl_helpers(&Path::new("target/Resources/hostd").join(&binary)).is_none());
    assert!(packaged_wsl_helpers(&Path::new("target").join("hostd").join(binary)).is_none());
}

#[cfg(windows)]
#[test]
fn watcher_unrelated_unicode_paths_do_not_split_utf8() {
    let base = Path::new(r"C:\a");
    let other = Path::new(r"C:\é\file");
    assert_eq!(relative_watch_name(base, other), None);
    assert!(!path_starts_with_norm(other, base));
    assert_eq!(
        relative_watch_name(base, Path::new(r"c:\A\é")),
        Some("é".into())
    );
}

#[test]
fn watcher_routes_nested_and_shared_paths_until_last_unwatch() {
    let tmp = TempDir::new().unwrap();
    let base = strip_windows_verbatim(&fs::canonicalize(tmp.path()).unwrap());
    let root = base.join("root");
    let nested = root.join("nested");
    let external = base.join("external");
    let replacement = base.join("replacement");
    fs::create_dir_all(&nested).unwrap();
    fs::create_dir(&external).unwrap();
    fs::create_dir(&replacement).unwrap();
    for path in [&root, &nested] {
        fs::write(path.join(".git"), format!("gitdir: {}", external.display())).unwrap();
    }
    let mut actor = WatcherActor::new(
        Arc::new(EventBus::new()),
        TreeWatcher::start(|_| {}).unwrap(),
    );
    let parent = WatchTargetKey::Project("parent".into());
    let child = WatchTargetKey::Project("child".into());
    actor.insert_target(parent.clone(), "parent".into(), None, &root);
    actor.insert_target(child.clone(), "child".into(), None, &nested);
    actor.sync_paths();
    let change =
        |path| Event::new(EventKind::Modify(notify::event::ModifyKind::Any)).add_path(path);
    actor.handle_event(change(nested.join("node_modules/pkg/file")));
    assert!(actor.next_deadline().is_none());
    let source = nested.join("src/file");
    #[cfg(windows)]
    let source = PathBuf::from(source.as_os_str().to_ascii_uppercase());
    actor.handle_event(change(source));
    let first = actor.next_deadline().unwrap();
    actor.handle_event(change(external.join("HEAD")));
    for key in [&parent, &child] {
        let pending = &actor.targets[key].pending;
        assert_eq!(pending[&WatchScope::Tree], first);
        assert!(pending.contains_key(&WatchScope::Git));
    }
    fs::write(
        nested.join(".git"),
        format!("gitdir: {}", replacement.display()),
    )
    .unwrap();
    actor.handle_event(change(nested.join(".git")));
    assert_eq!(actor.routes[&watch_route(&external)], vec![parent.clone()]);
    assert_eq!(
        actor.routes[&watch_route(&replacement)],
        vec![child.clone()]
    );
    actor.remove_target(&parent);
    assert!(!actor.routes.contains_key(&watch_route(&external)));
    let now = Instant::now();
    let later = now + Duration::from_secs(60);
    let pending = &mut actor.targets.get_mut(&child).unwrap().pending;
    pending.insert(WatchScope::Tree, now);
    pending.insert(WatchScope::Git, later);
    actor.pending_targets.insert(child.clone());
    actor.pending_at = Some(now);
    actor.flush_due(&SearchCaches::new());
    assert_eq!(actor.next_deadline(), Some(later));
    assert_eq!(actor.targets[&child].pending.len(), 1);
    assert_eq!(actor.targets[&child].pending[&WatchScope::Git], later);
    actor.remove_target(&child);
    assert!(actor.routes.is_empty());
    assert!(actor.next_deadline().is_none());
}

#[test]
fn watcher_rescan_refreshes_git_paths_without_losing_pending_changes() {
    let tmp = TempDir::new().unwrap();
    let base = strip_windows_verbatim(&fs::canonicalize(tmp.path()).unwrap());
    let root = base.join("repo");
    let old_git = base.join("old-git");
    let new_git = base.join("new-git");
    for dir in [&root, &old_git, &new_git] {
        fs::create_dir(dir).unwrap();
    }
    fs::write(root.join(".git"), format!("gitdir: {}", old_git.display())).unwrap();
    let mut actor = WatcherActor::new(
        Arc::new(EventBus::new()),
        TreeWatcher::start(|_| {}).unwrap(),
    );
    let key = WatchTargetKey::Project("project".into());
    actor.insert_target(key.clone(), "project".into(), None, &root);
    actor.sync_paths();
    actor.handle_event(
        Event::new(EventKind::Modify(notify::event::ModifyKind::Any))
            .add_path(root.join("source.rs")),
    );
    let deadline = actor.next_deadline().unwrap();
    fs::write(root.join(".git"), format!("gitdir: {}", new_git.display())).unwrap();

    // Overflow and notify errors both enter through mark_all_rescan.
    actor.mark_all_rescan();
    assert_eq!(actor.targets[&key].git_dirs, vec![new_git.clone()]);
    assert!(!actor.routes.contains_key(&watch_route(&old_git)));
    assert_eq!(actor.routes[&watch_route(&new_git)], vec![key.clone()]);
    assert!(actor.rebuild);
    assert_eq!(actor.next_deadline(), Some(deadline));
    assert!(actor.targets[&key].pending.contains_key(&WatchScope::Tree));
    assert!(actor.targets[&key].pending.contains_key(&WatchScope::Git));
}

#[test]
fn watcher_repeated_project_watch_preserves_pending_changes() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().join("repo");
    fs::create_dir(&root).unwrap();
    let watcher = TreeWatcher::start(|_| {}).unwrap();
    let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
    let key = WatchTargetKey::Project("project".into());
    actor.insert_target(key.clone(), "project".into(), None, &root);
    let root = actor.targets[&key].root.clone();
    actor.handle_event(
        Event::new(EventKind::Modify(notify::event::ModifyKind::Any)).add_path(root.join("src.rs")),
    );
    let deadline = actor.next_deadline().unwrap();
    fs::create_dir(root.join(".git")).unwrap();
    actor.insert_target(key.clone(), "project".into(), None, &root);
    assert_eq!(actor.targets[&key].git_dirs, vec![root.join(".git")]);
    assert!(actor.targets[&key].pending.contains_key(&WatchScope::Git));
    assert_eq!(actor.next_deadline(), Some(deadline));
    assert!(actor.targets[&key].pending.contains_key(&WatchScope::Tree));
    assert!(actor.pending_targets.contains(&key));
}

#[test]
fn git_index_event_refreshes_search_for_force_added_files() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    init_git_repo(&repo);
    fs::write(repo.join(".gitignore"), "hidden.txt\n").unwrap();
    fs::write(repo.join("hidden.txt"), "hidden").unwrap();
    let (svc, bus) = make_service(tmp.path());
    let mut actor = WatcherActor::new(bus, TreeWatcher::start(|_| {}).unwrap());
    let (ack, _armed) = mpsc::sync_channel(1);
    actor.handle_command(WatcherCommand::WatchProject {
        project_id: "project".into(),
        location: serde_json::from_value(posix_loc(&repo)).unwrap(),
        ack,
    });
    let query = json!({"projectLocation": posix_loc(&repo), "query": "hidden.txt"});
    let matches = || {
        [
            svc.handle_search_project_files(&query).unwrap(),
            svc.handle_search_project_tree(&query).unwrap(),
        ]
        .map(|result| result["entries"].as_array().unwrap().len())
    };
    assert_eq!(matches(), [0, 0]);
    assert!(
        Command::new("git")
            .current_dir(&repo)
            .args(["add", "-f", "hidden.txt"])
            .output()
            .unwrap()
            .status
            .success()
    );

    let key = WatchTargetKey::Project("project".into());
    let index = actor.targets[&key].root.join(".git/index");
    actor.handle_event(
        Event::new(EventKind::Modify(notify::event::ModifyKind::Any)).add_path(index),
    );
    let pending = &mut actor.targets.get_mut(&key).unwrap().pending;
    assert_eq!(pending.len(), 1);
    let now = Instant::now();
    *pending.get_mut(&WatchScope::Git).unwrap() = now;
    actor.pending_at = Some(now);
    actor.flush_due(&svc.watcher.search);
    assert_eq!(matches(), [1, 1]);
    svc.clean_shutdown();
}

#[test]
fn watcher_flush_only_visits_pending_targets() {
    let tmp = TempDir::new().unwrap();
    let watcher = TreeWatcher::start(|_| {}).unwrap();
    let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
    let mut changed = PathBuf::new();
    let mut changed_key = None;
    for index in 0..128 {
        let root = tmp.path().join(format!("worktree-{index}"));
        fs::create_dir(&root).unwrap();
        let key = WatchTargetKey::Project(format!("project-{index}"));
        actor.insert_target(key.clone(), format!("project-{index}"), None, &root);
        if index == 0 {
            changed = fs::canonicalize(root)
                .map(|p| strip_windows_verbatim(&p))
                .unwrap();
            changed_key = Some(key);
        }
    }
    let key = changed_key.unwrap();
    actor.handle_event(
        Event::new(EventKind::Modify(notify::event::ModifyKind::Any))
            .add_path(changed.join("file")),
    );
    assert_eq!(actor.pending_targets.len(), 1);
    assert!(actor.pending_targets.contains(&key));
    let now = Instant::now();
    actor
        .targets
        .get_mut(&key)
        .unwrap()
        .pending
        .insert(WatchScope::Tree, now);
    actor.pending_at = Some(now);
    actor.flush_due(&SearchCaches::new());
    assert!(actor.pending_targets.is_empty());
    assert!(
        actor
            .targets
            .values()
            .all(|target| target.pending.is_empty())
    );

    actor.mark_targets_dirty();
    assert_eq!(actor.pending_targets.len(), 128);
    actor.remove_target(&key);
    assert_eq!(actor.pending_targets.len(), 127);
}

#[test]
#[ignore = "manual watcher hot-path microbenchmark"]
fn watcher_event_routing_microbenchmark() {
    let tmp = TempDir::new().unwrap();
    let base = strip_windows_verbatim(&fs::canonicalize(tmp.path()).unwrap());
    let watcher = TreeWatcher::start(|_| {}).unwrap();
    let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
    let search = SearchCaches::new();
    let mut ignored = Vec::new();
    let mut normal = Vec::new();
    let mut external_git = Vec::new();
    let event = |path| Event::new(EventKind::Modify(notify::event::ModifyKind::Any)).add_path(path);
    for index in 0..128 {
        let parent = base.join(format!("project-{}", index / 2));
        let root = if index % 2 == 0 {
            parent
        } else {
            parent.join("nested")
        };
        let common = base.join(format!("git-{index}"));
        let git_dir = common.join("worktrees").join("work");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&git_dir).unwrap();
        fs::write(root.join(".git"), format!("gitdir: {}", git_dir.display())).unwrap();
        fs::write(git_dir.join("commondir"), "../..").unwrap();
        let id = format!("project-{index}");
        actor.insert_target(WatchTargetKey::Project(id.clone()), id, None, &root);
        ignored.push(event(
            root.join("node_modules").join("pkg").join("index.js"),
        ));
        normal.push(event(root.join("src").join("main.rs")));
        external_git.push(event(common.join("refs").join("heads").join("main")));
    }
    assert_eq!(actor.targets.len(), 128);
    assert!(
        actor
            .targets
            .values()
            .all(|target| target.git_dirs.len() == 2)
    );
    actor.sync_paths();
    for (name, events) in [
        ("ignored", ignored),
        ("normal", normal),
        ("external-git", external_git),
    ] {
        let count = events.len();
        let start = Instant::now();
        for event in events {
            actor.handle_event(event);
            actor.flush_due(&search);
            std::hint::black_box(actor.next_deadline());
        }
        eprintln!("128 targets, {count} {name} events: {:?}", start.elapsed());
    }
}

#[test]
fn watcher_reports_a_worktree_inside_a_folder_its_project_ignores() {
    let tmp = TempDir::new().unwrap();
    let base = strip_windows_verbatim(&fs::canonicalize(tmp.path()).unwrap());
    let project = base.join("repo");
    let worktree = project.join(".poracode/worktrees/topic");
    fs::create_dir_all(&worktree).unwrap();
    fs::create_dir_all(project.join("node_modules/pkg")).unwrap();
    let (tx, rx) = mpsc::channel();
    let watcher = TreeWatcher::start(move |event| {
        let _ = tx.send(event);
    })
    .unwrap();
    let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
    actor.insert_target(
        WatchTargetKey::Project("project".into()),
        "project".into(),
        None,
        &project,
    );
    actor.insert_target(
        WatchTargetKey::Project("topic".into()),
        "topic".into(),
        None,
        &worktree,
    );
    assert!(actor.sync_paths());

    fs::write(project.join("node_modules/pkg/index.js"), "ignored").unwrap();
    let deadline = Instant::now() + HANG_GUARD;
    let mut handle_until = |path: &Path| {
        loop {
            let event: Event = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap()
                .unwrap();
            assert!(!event.paths.iter().any(|path| path.ends_with("index.js")));
            let found = event.paths.iter().any(|seen| seen == path);
            actor.handle_event(event);
            if found {
                break;
            }
        }
    };
    let folder = worktree.join("src");
    fs::create_dir(&folder).unwrap();
    handle_until(&folder);
    let file = folder.join("main.rs");
    fs::write(&file, "changed").unwrap();
    handle_until(&file);

    let pending = |name: &str| {
        !actor.targets[&WatchTargetKey::Project(name.into())]
            .pending
            .is_empty()
    };
    assert!(pending("topic"));
}

#[test]
fn watcher_batch_worktrees_promote_and_demote_roots() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().join("repo");
    let child = root.join("child");
    fs::create_dir_all(&child).unwrap();
    let root = strip_windows_verbatim(&fs::canonicalize(root).unwrap());
    let child = strip_windows_verbatim(&fs::canonicalize(child).unwrap());
    let watcher = TreeWatcher::start(|_| {}).unwrap();
    let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
    let parent_key = WatchTargetKey::Project("parent".into());
    actor.insert_target(parent_key.clone(), "parent".into(), None, &root);
    actor.insert_target(
        WatchTargetKey::Project("child".into()),
        "child".into(),
        None,
        &child,
    );
    actor.sync_paths();
    assert!(actor.registered.contains(&root));
    assert!(!actor.registered.contains(&child));
    actor.remove_target(&parent_key);
    actor.sync_paths();
    assert!(actor.registered.contains(&child));
    actor.insert_target(parent_key.clone(), "parent".into(), None, &root);
    actor.sync_paths();
    assert!(actor.registered.contains(&root));
    assert!(!actor.registered.contains(&child));
    actor.remove_target(&parent_key);
    actor.remove_target(&WatchTargetKey::Project("child".into()));

    let paths: Vec<String> = (0..128)
        .map(|index| {
            let path = tmp.path().join(format!("worktree-{index}"));
            fs::create_dir(&path).unwrap();
            strip_windows_verbatim(&fs::canonicalize(path).unwrap())
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    let (ack, received) = mpsc::sync_channel(1);
    let start = Instant::now();
    actor.handle_command(WatcherCommand::WatchWorktrees {
        project_id: "batch".into(),
        worktree_paths: paths,
        ack,
    });
    let add = start.elapsed();
    received.recv().unwrap();
    assert_eq!(actor.targets.len(), 128);
    assert_eq!(actor.registered.len(), 128);
    let start = Instant::now();
    actor.handle_command(WatcherCommand::UnwatchProject {
        project_id: "batch".into(),
    });
    let remove = start.elapsed();
    assert!(actor.targets.is_empty());
    assert!(actor.registered.is_empty());
    assert!(actor.path_refs.is_empty());
    assert!(actor.retry_at.is_none());
    eprintln!("128 worktrees: add {add:?}, remove {remove:?}");
}

#[cfg(target_os = "linux")]
#[test]
fn wsl_watch_staging_rejects_changed_source_and_cache() {
    let home = tempfile::tempdir().expect("home");
    let binary = home.path().join("source with spaces");
    fs::write(&binary, "#!/bin/sh\nprintf '%s' \"$1\"\n").expect("watch helper");
    let (_, digest) = super::super::wsl::sha256_file_hex(&binary).expect("hash");
    let run = || {
        Command::new("/bin/sh")
            .env("HOME", home.path())
            .arg("-c")
            .arg(format!(
                "wslpath() {{ printf '%s' \"$3\"; }}\n{}",
                super::WSL_HELPER_START
            ))
            .arg("watch-test")
            .arg("--watch-v1")
            .arg(&binary)
            .arg(&digest)
            .arg(&binary)
            .arg(&digest)
            .output()
            .expect("launch")
    };
    let cache = home
        .path()
        .join(".poracode/wsl-helpers")
        .join(&digest)
        .join("poracode-wslexec");
    let first = run();
    assert!(
        first.status.success(),
        "{}",
        String::from_utf8_lossy(&first.stderr)
    );
    assert_eq!(first.stdout, b"--watch-v1");
    fs::write(&binary, "#!/bin/sh\necho changed\n").expect("change source");
    assert_eq!(run().stdout, b"--watch-v1");
    fs::write(&cache, "#!/bin/sh\necho changed\n").expect("change cache");
    assert!(!run().status.success());
    fs::remove_file(&cache).expect("remove fixture cache");
    assert!(!run().status.success());
    assert!(!cache.exists());
    fs::write(&binary, "#!/bin/sh\nprintf '%s' \"$1\"\n").expect("restore source");
    fs::write(&cache, "damaged").expect("bad cached copy");
    assert_eq!(run().stdout, b"--watch-v1");
    assert_eq!(
        fs::read(&cache).expect("cache"),
        fs::read(&binary).expect("source")
    );
    fs::remove_file(&cache).expect("remove cache");
    std::os::unix::fs::symlink(&binary, &cache).expect("aliased cache");
    assert!(!run().status.success());
}

#[cfg(windows)]
#[test]
#[ignore = "requires Ubuntu WSL and PORACODE_WSL_HELPERS_DIR with a Linux wslexec helper"]
fn wsl_watcher_large_project_and_external_worktree() {
    struct Fixture(String);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = Command::new("wsl.exe")
                .args([
                    "-d",
                    "Ubuntu",
                    "--exec",
                    "python3",
                    "-c",
                    "import shutil,sys; shutil.rmtree(sys.argv[1], ignore_errors=True)",
                    &self.0,
                ])
                .status();
        }
    }
    let fixture = Fixture(format!("/tmp/poracode-watch-test-{}", Uuid::new_v4()));
    let root = format!("{}/project", fixture.0);
    let worktree = format!("{}/external", fixture.0);
    let script = "import os,sys,time; base=sys.argv[1]; root=base+'/project'; os.makedirs(root); os.makedirs(base+'/external'); t=time.monotonic(); [os.makedirs(root+'/d'+str(i)) for i in range(100)]; [(open(root+'/d'+str(i//1000)+'/f'+str(i),'w').close()) for i in range(100000)]; print('fixture seconds',time.monotonic()-t)";
    let output = Command::new("wsl.exe")
        .args([
            "-d", "Ubuntu", "--exec", "python3", "-c", script, &fixture.0,
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    eprintln!("{}", String::from_utf8_lossy(&output.stdout));
    let bus = Arc::new(EventBus::new());
    let (_, rx) = bus.subscribe_v3(true);
    let watcher = super::WatcherCoordinator::new(bus);
    watcher.watch_project(
        "wsl-test",
        super::ProjectLocation::Wsl {
            distro: "Ubuntu".into(),
            linux_path: root.clone(),
            unc_path: format!(r"\\wsl.localhost\Ubuntu{}", root.replace('/', r"\")),
            remote_server_id: None,
        },
    );
    watcher.watch_worktrees("wsl-test", vec![worktree.clone()]);
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut project_ready = false;
    let mut worktree_ready = false;
    while Instant::now() < deadline && !(project_ready && worktree_ready) {
        if let Ok(BusMessage::Desktop(_, ev)) = rx.recv_timeout(Duration::from_millis(200))
            && ev["type"] == json!("project-tree-changed")
            && ev["wslWatch"] == "native-v1"
        {
            if ev.get("worktreePath").is_some() {
                worktree_ready = ev["worktreePath"] == worktree;
            } else {
                project_ready = true;
            }
        }
    }
    assert!(
        project_ready && worktree_ready,
        "WSL watches did not initialize"
    );
    for (path, is_worktree) in [
        (format!("{root}/d20/f20999"), false),
        (format!("{root}/d99/f99999"), false),
        (format!("{worktree}/changed"), true),
    ] {
        let start = Instant::now();
        let status = Command::new("wsl.exe")
            .args([
                "-d",
                "Ubuntu",
                "--exec",
                "python3",
                "-c",
                "import sys; open(sys.argv[1],'a').write('change')",
                &path,
            ])
            .status()
            .unwrap();
        assert!(status.success());
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut found = false;
        while Instant::now() < deadline {
            if let Ok(BusMessage::Desktop(_, ev)) = rx.recv_timeout(Duration::from_millis(200))
                && ev["type"] == json!("project-tree-changed")
                && ev["wslWatch"] == "native-v1"
                && ev.get("worktreePath").is_some() == is_worktree
            {
                found = true;
                break;
            }
        }
        assert!(found, "missing change for {path}");
        eprintln!("change {path}: {:?}", start.elapsed());
    }
    {
        let watches = watcher.wsl_watches.lock().unwrap();
        let project = watches.get("wsl-test").unwrap();
        project
            .child
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .kill()
            .unwrap();
    }
    for expected in ["unavailable", "native-v1"] {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let message = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("WSL watcher recovery");
            if let BusMessage::Desktop(_, event) = message
                && event["type"] == "project-tree-changed"
                && event.get("worktreePath").is_none()
                && event["wslWatch"] == expected
            {
                break;
            }
        }
    }
    let start = Instant::now();
    watcher.shutdown();
    assert!(
        start.elapsed() < Duration::from_secs(15),
        "shutdown took {:?}",
        start.elapsed()
    );
    eprintln!("shutdown: {:?}", start.elapsed());
}

#[cfg(target_os = "linux")]
#[test]
fn watcher_reattaches_recreated_root_and_releases_it() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().join("repo");
    fs::create_dir(&root).unwrap();
    let root = fs::canonicalize(root).unwrap();
    let (tx, rx) = mpsc::channel();
    let watcher = TreeWatcher::start(move |event| {
        let _ = tx.send(event);
    })
    .unwrap();
    let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
    let key = WatchTargetKey::Project("project".into());
    actor.insert_target(key.clone(), "project".into(), None, &root);
    actor.sync_paths();
    assert!(actor.registered.contains(&root));

    fs::rename(&root, tmp.path().join("moved")).unwrap();
    let deadline = Instant::now() + HANG_GUARD;
    while actor.retry_at.is_none() {
        let event: notify::Result<Event> = rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .unwrap();
        actor.handle_event(event.unwrap());
    }
    actor.retry_at = Some(Instant::now());
    actor.retry_due();
    assert!(actor.retry_at.is_some());
    fs::create_dir(&root).unwrap();
    actor.retry_at = Some(Instant::now());
    actor.retry_due();
    assert!(actor.registered.contains(&root));
    assert!(actor.retry_at.is_none());

    let file = root.join("new.txt");
    fs::write(&file, "new").unwrap();
    let deadline = Instant::now() + HANG_GUARD;
    loop {
        let event: notify::Result<Event> = rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .unwrap();
        if event.unwrap().paths.contains(&file) {
            break;
        }
    }
    actor.remove_target(&key);
    actor.sync_paths();
    assert!(actor.registered.is_empty());
    assert!(actor.path_refs.is_empty());
    assert!(actor.retry_at.is_none());
}

#[test]
fn watcher_retries_failed_registration_only_while_referenced() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().join("missing");
    let watcher = TreeWatcher::start(|_| {}).unwrap();
    let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
    let key = WatchTargetKey::Project("missing".into());
    actor.add_path(&root, &key);
    actor.sync_paths();
    assert!(actor.retry_at.is_some());
    fs::create_dir(&root).unwrap();
    actor.retry_at = Some(Instant::now());
    actor.retry_due();
    assert!(actor.registered.contains(&root));
    assert!(actor.retry_at.is_none());
    actor.remove_path(&root, &key);
    actor.sync_paths();
    assert!(actor.registered.is_empty());
    assert!(actor.retry_at.is_none());
}

#[test]
fn a_watch_armed_after_its_caller_gave_up_reports_the_checkout() {
    let tmp = TempDir::new().unwrap();
    init_git_repo(tmp.path());
    for caller_waits in [true, false] {
        let watcher = TreeWatcher::start(|_| {}).unwrap();
        let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
        let (ack, armed) = mpsc::sync_channel(1);
        let armed = caller_waits.then_some(armed);
        actor.handle_command(WatcherCommand::WatchProject {
            project_id: "project".into(),
            location: serde_json::from_value(posix_loc(tmp.path())).unwrap(),
            ack,
        });
        let key = WatchTargetKey::Project("project".into());
        assert_eq!(actor.targets[&key].pending.is_empty(), caller_waits);
        assert_eq!(armed.is_some_and(|rx| rx.try_recv().is_ok()), caller_waits);
    }
}

#[test]
fn watcher_rescans_recovered_roots_even_while_another_root_is_missing() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().join("repo");
    fs::create_dir(&root).unwrap();
    let root = strip_windows_verbatim(&fs::canonicalize(root).unwrap());
    let missing = tmp.path().join("missing");
    let watcher = TreeWatcher::start(|_| {}).unwrap();
    let mut actor = WatcherActor::new(Arc::new(EventBus::new()), watcher);
    let key = WatchTargetKey::Project("project".into());
    actor.insert_target(key.clone(), "project".into(), None, &root);
    actor.add_path(&missing, &key);
    actor.request_rebuild();
    actor.retry_at = Some(Instant::now());
    actor.retry_due();
    assert!(actor.registered.contains(&root));
    assert!(actor.retry_at.is_some());
    assert!(!actor.targets.get(&key).unwrap().pending.is_empty());

    actor.targets.get_mut(&key).unwrap().pending.clear();
    actor.retry_at = Some(Instant::now());
    actor.retry_due();
    assert!(actor.targets.get(&key).unwrap().pending.is_empty());
    actor.remove_path(&missing, &key);
    actor.sync_paths();
    assert!(actor.retry_at.is_none());
    assert_eq!(actor.retry_delay, Duration::from_millis(250));
}

#[test]
fn watcher_publishes_tree_and_git_events_and_clean_shutdown() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, bus) = make_service(tmp.path());
    let (_conn_id, rx) = bus.subscribe_v3(true);
    let loc = posix_loc(&repo);

    svc.dispatch(
        "gitWatchProject",
        &json!({ "projectId": "proj-1", "projectLocation": loc }),
    )
    .unwrap();

    let search = |command| {
        let response = svc
            .dispatch(
                command,
                &json!({"projectLocation":loc, "query":"watched.txt"}),
            )
            .unwrap();
        response["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["path"] == "watched.txt")
    };
    assert!(!search("searchProjectTree"));
    assert!(!search("searchProjectFiles"));
    fs::write(repo.join("watched.txt"), "hello").unwrap();

    let deadline = Instant::now() + HANG_GUARD;
    let mut saw_tree = false;
    while Instant::now() < deadline && !saw_tree {
        if let Ok(BusMessage::Desktop(_, ev)) = rx.recv_timeout(Duration::from_millis(200))
            && ev["type"] == json!("project-tree-changed")
            && ev["projectId"] == json!("proj-1")
        {
            saw_tree = true;
        }
    }
    assert!(saw_tree, "expected project-tree-changed event from watcher");
    assert!(search("searchProjectTree"));
    assert!(search("searchProjectFiles"));

    // Trigger a commit so .git/refs/heads/main updates -> git-changed
    let out = Command::new("git")
        .args(["add", "watched.txt"])
        .current_dir(&repo)
        .output()
        .unwrap();
    assert!(out.status.success());
    let out2 = Command::new("git")
        .args(["commit", "-m", "watched commit"])
        .current_dir(&repo)
        .output()
        .unwrap();
    assert!(out2.status.success());

    let deadline2 = Instant::now() + HANG_GUARD;
    let mut saw_git = false;
    while Instant::now() < deadline2 && !saw_git {
        if let Ok(BusMessage::Desktop(_, ev)) = rx.recv_timeout(Duration::from_millis(200))
            && ev["type"] == json!("git-changed")
            && ev["projectId"] == json!("proj-1")
        {
            saw_git = true;
        }
    }
    assert!(saw_git, "expected git-changed event from watcher");

    svc.dispatch("gitUnwatchProject", &json!({ "projectId": "proj-1" }))
        .unwrap();
    svc.clean_shutdown();
    svc.clean_shutdown();
}

#[test]
fn watcher_shares_live_status_until_last_remote_disconnects() {
    use crate::events::BusMessage;
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, bus) = make_service(tmp.path());
    let svc = Arc::new(svc);
    let db = Arc::new(crate::db::EmbeddedDb::open(&tmp.path().join("db.sqlite")).unwrap());
    db.upsert_project(&json!({"id":"p","name":"Project","location":posix_loc(&repo),"createdAt":"2026-01-01T00:00:00.000Z"}),0,&bus).unwrap();
    svc.enable_live_git(db);
    let (a, first) = bus.subscribe_v3(false);
    let (b, second) = bus.subscribe_v3(false);
    let (_, desktop) = bus.subscribe_v3(true);
    let interest = vec![json!({"kind":"target","projectId":"p"})];
    let next = |rx: &Receiver<BusMessage>| {
        let deadline = Instant::now() + HANG_GUARD;
        loop {
            if let BusMessage::Shared(_, e) = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap()
                && e["type"] == "remote-git-state"
            {
                return e;
            }
        }
    };
    let host = crate::remote_profile::identity(tmp.path(), "test").unwrap()["desktopId"]
        .as_str()
        .unwrap()
        .to_owned();
    let key = format!("target\0{}:{host}\x001:p\x000:", host.len());
    let status = |e: &Value| e["patch"]["targets"][&key]["status"].clone();
    bus.record_git_interests(&a, interest.clone());
    bus.record_git_interests(&b, interest.clone());
    let initial = next(&first);
    assert_eq!(status(&initial)["branch"], "main");
    assert!(Arc::ptr_eq(&initial, &next(&second)));
    assert!(Arc::ptr_eq(&initial, &next(&desktop)));
    fs::write(repo.join("README.md"), "edit\n").unwrap();
    let edit = next(&first);
    assert!(Arc::ptr_eq(&edit, &next(&second)));
    assert_eq!(status(&edit)["unstaged"][0]["path"], "README.md");
    assert!(edit["patch"]["revision"].as_u64() > initial["patch"]["revision"].as_u64());
    // A file-only update never retransmits the Git list.
    bus.publish(json!({"type":"project-tree-changed","projectId":"p","gitChanged":false}));
    let files = next(&first);
    assert_eq!(files["patch"]["treeChanged"]["projectId"], "p");
    assert!(files["patch"].get("targets").is_none());
    assert!(Arc::ptr_eq(&files, &next(&second)));
    bus.publish(json!({"type":"git-changed","projectId":"p"}));
    assert!(first.recv_timeout(Duration::from_millis(500)).is_err());
    bus.unsubscribe(&a);
    assert!(
        Command::new("git")
            .args(["add", "README.md"])
            .current_dir(&repo)
            .status()
            .unwrap()
            .success()
    );
    let stage = next(&second);
    assert_eq!(status(&stage)["staged"][0]["path"], "README.md");
    let local = json!({"projectId":"p","projectLocation":posix_loc(&repo)});
    svc.dispatch("gitWatchProject", &local).unwrap();
    bus.unsubscribe(&b);
    let until = Instant::now() + HANG_GUARD;
    while !svc.watches.lock().unwrap().remote.is_empty() {
        assert!(Instant::now() < until);
        thread::sleep(Duration::from_millis(10));
    }
    assert!(svc.watches.lock().unwrap().registered.contains_key("p"));
    svc.dispatch("gitUnwatchProject", &local).unwrap();
    let until = Instant::now() + HANG_GUARD;
    while !svc.watches.lock().unwrap().registered.is_empty() {
        assert!(Instant::now() < until);
        thread::sleep(Duration::from_millis(10));
    }
    fs::write(repo.join("README.md"), "unobserved\n").unwrap();
    assert!(second.recv_timeout(Duration::from_millis(500)).is_err());
    let (c, reconnected) = bus.subscribe_v3(false);
    bus.record_git_interests(&c, interest);
    let latest = next(&reconnected);
    assert_eq!(status(&latest)["unstaged"][0]["path"], "README.md");
    bus.unsubscribe(&c);
    svc.clean_shutdown();
}

#[test]
fn watcher_does_not_confirm_missing_roots_or_partial_checkouts() {
    let tmp = TempDir::new().unwrap();
    let (svc, _) = make_service(tmp.path());
    let repo = tmp.path().join("repo");
    fs::create_dir_all(repo.join("nested")).unwrap();
    init_git_repo(&repo);
    for name in ["missing", "nested"] {
        let location = posix_loc(&repo.join(name));
        assert!(
            svc.dispatch(
                "gitWatchProject",
                &json!({"projectId":name, "projectLocation":location})
            )
            .is_err()
        );
    }
    svc.clean_shutdown();
}

#[test]
fn watcher_ignores_noisy_paths_and_emits_nothing_when_idle() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(repo.join("node_modules/pkg")).unwrap();
    // An initial commit can start background Git maintenance and lock
    // refs while the test is measuring the absence of metadata changes.
    assert!(
        Command::new("git")
            .args(["init", "-q"])
            .current_dir(&repo)
            .status()
            .unwrap()
            .success()
    );
    fs::create_dir_all(repo.join(".git/worktrees/topic")).unwrap();
    // FSEvents can replay setup on the first mutation and can batch
    // delivery past the idle window. Observe a sibling marker before
    // registration and after the ignored writes, without draining the
    // project's event receiver or introducing changes under its root.
    #[cfg(target_os = "macos")]
    let sync_events = {
        let (tx, rx) = mpsc::channel();
        use notify::Watcher as _;
        let mut fence = notify::recommended_watcher(move |event: notify::Result<Event>| {
            let _ = tx.send(event);
        })
        .unwrap();
        fence
            .watch(tmp.path(), notify::RecursiveMode::NonRecursive)
            .unwrap();
        let parent = tmp.path();
        move |marker: &str| {
            let _keep_watching = &fence;
            fs::write(parent.join(marker), "ready").unwrap();
            let deadline = Instant::now() + HANG_GUARD;
            loop {
                let event = rx
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .expect("missing filesystem marker")
                    .unwrap();
                if event.paths.iter().any(|p| p.ends_with(marker)) {
                    break;
                }
            }
        }
    };
    #[cfg(target_os = "macos")]
    sync_events("setup-complete");
    let (svc, bus) = make_service(tmp.path());
    let (_conn_id, rx) = bus.subscribe_v3(true);
    let loc = posix_loc(&repo);

    svc.dispatch(
        "gitWatchProject",
        &json!({ "projectId": "proj-noise", "projectLocation": loc }),
    )
    .unwrap();

    fs::write(repo.join("node_modules/pkg/index.js"), "console.log(1);").unwrap();
    fs::write(repo.join(".git/index.lock"), "lock").unwrap();
    for dir in [".git", ".git/worktrees/topic"] {
        let cookies = repo.join(dir).join("fsmonitor--daemon/cookies");
        fs::create_dir_all(&cookies).unwrap();
        fs::write(cookies.join("123-4"), "").unwrap();
        fs::remove_file(cookies.join("123-4")).unwrap();
    }

    #[cfg(target_os = "macos")]
    sync_events("writes-complete");
    let idle_deadline = Instant::now() + Duration::from_millis(450);
    while Instant::now() < idle_deadline {
        if let Ok(BusMessage::Desktop(_, ev)) = rx.recv_timeout(Duration::from_millis(50)) {
            let kind = ev["type"].as_str().unwrap_or("");
            assert!(
                kind != "project-tree-changed" && kind != "git-changed",
                "unexpected watcher event for ignored/idle repo: {ev}"
            );
        }
    }

    // gitWatchProject acknowledges registration. Exercise both scopes
    // after the quiet assertion so marker writes cannot pollute it.
    fs::write(repo.join("ready.txt"), "ready").unwrap();
    fs::write(repo.join(".git/ORIG_HEAD"), "ready").unwrap();
    let deadline = Instant::now() + HANG_GUARD;
    let mut tree = false;
    let mut git = false;
    while !(tree && git) {
        let event = rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .expect("watcher did not publish both readiness events");
        if let BusMessage::Desktop(_, ev) = event {
            tree |= ev["type"] == "project-tree-changed";
            git |= ev["type"] == "git-changed";
        }
    }

    svc.dispatch("gitUnwatchProject", &json!({ "projectId": "proj-noise" }))
        .unwrap();
    svc.clean_shutdown();
}

#[test]
fn wsl_clone_keeps_the_linux_checkout_separate_from_the_windows_result() {
    let parent = ProjectLocation::Wsl {
        distro: "Ubuntu".to_owned(),
        linux_path: "/home/me/work/".to_owned(),
        unc_path: r"\\wsl.localhost\Ubuntu\home\me\work\".to_owned(),
        remote_server_id: None,
    };
    let checkout = cloned_location(&parent, "my repo");
    assert_eq!(checkout.posix_path(), "/home/me/work/my repo");
    assert_eq!(
        checkout.fs_path(),
        r"\\wsl.localhost\Ubuntu\home\me\work\my repo"
    );
    assert_eq!(
        resolve_cloned_project_path(&parent, "my repo"),
        checkout.fs_path()
    );
}

#[cfg(windows)]
#[test]
#[ignore = "requires a WSL distro named by PORACODE_TEST_WSL_DISTRO"]
fn wsl_clone_checks_the_saved_parent_and_never_redirects_an_explicit_clone() {
    let distro = std::env::var("PORACODE_TEST_WSL_DISTRO").unwrap();
    let tmp = TempDir::new().unwrap();
    let (svc, _) = make_service(tmp.path());
    let default_parent = svc
        .dispatch("resolveWslProjectParent", &json!({"distro": distro}))
        .unwrap();
    let fixture = TempDir::new_in(default_parent.as_str().unwrap()).unwrap();
    let parent = fixture.path().join("work $x ' ü");
    fs::create_dir(&parent).unwrap();
    let unc = parent.to_str().unwrap();
    let (_, linux) = super::super::wsl::parse_wsl_unc_path(unc).unwrap();
    let location = ProjectLocation::Wsl {
        distro: distro.clone(),
        linux_path: linux.clone(),
        unc_path: unc.to_owned(),
        remote_server_id: None,
    };
    let home = exec_shell_script(&location, "printf %s \"$HOME\"\n", &[]).unwrap();
    assert_eq!(default_parent, location_unc_path(&distro, &home));
    let resolve = |saved: &str| {
        svc.dispatch(
            "resolveWslProjectParent",
            &json!({"distro": distro, "saved": saved}),
        )
        .unwrap()
    };
    assert_eq!(resolve(unc), unc);
    assert_eq!(
        resolve(r"\\wsl.localhost\Other\tmp"),
        location_unc_path(&distro, &home)
    );
    exec_git(&location, &["init", "--bare", "source"]).unwrap();
    let payload = json!({
        "parentLocation": location, "name": "my copy",
        "source": { "kind": "url", "url": format!("{linux}/source") },
    });
    let result = svc.dispatch("cloneRepo", &payload).unwrap();
    assert_eq!(result["path"], parent.join("my copy").to_str().unwrap());
    assert!(parent.join("my copy/.git/HEAD").is_file());
    fs::rename(&parent, fixture.path().join("moved")).unwrap();
    assert_eq!(resolve(unc), location_unc_path(&distro, &home));
    assert_eq!(
        svc.dispatch("cloneRepo", &payload).unwrap_err(),
        "The selected WSL project folder is unavailable."
    );
    assert!(!parent.exists());
}

#[test]
fn clone_sources_are_never_read_as_options() {
    let tmp = TempDir::new().unwrap();
    let (svc, _) = make_service(tmp.path());
    let clone = |source: Value| {
        let payload =
            json!({ "parentLocation": posix_loc(tmp.path()), "name": "copy", "source": source });
        svc.dispatch("cloneRepo", &payload).unwrap_err()
    };
    // Without the separator git reports an unknown option instead.
    let refused = clone(json!({ "kind": "url", "url": "--no-such-option" }));
    assert!(refused.contains("does not exist"), "{refused}");
    let refused = clone(json!({ "kind": "github", "nameWithOwner": "--help" }));
    assert!(refused.contains("not valid"), "{refused}");
}

/// The project must be ready to work in after the clone, with no command to run.
#[test]
fn a_clone_downloads_its_submodules_and_survives_one_it_cannot_read() {
    let tmp = TempDir::new().unwrap();
    let (api, outer) = (tmp.path().join("api"), tmp.path().join("outer"));
    for repo in [&api, &outer] {
        fs::create_dir_all(repo).unwrap();
        init_git_repo(repo);
    }
    let run = |args: &[&str]| {
        let status = Command::new("git").args(args).current_dir(&outer).status();
        assert!(status.unwrap().success(), "git {args:?}");
    };
    let source = api.to_string_lossy();
    run(&[
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        &source,
        "api",
    ]);
    run(&["commit", "-qm", "add api"]);

    // Git refuses a submodule from a local folder, as it would an unreachable one.
    let (svc, _) = make_service(tmp.path());
    let payload = json!({
        "parentLocation": posix_loc(tmp.path()),
        "name": "copy",
        "source": { "kind": "url", "url": outer.to_string_lossy() },
    });
    svc.dispatch("cloneRepo", &payload).unwrap();
    let copy = tmp.path().join("copy");
    assert!(copy.join("README.md").is_file());
    assert!(!copy.join("api/README.md").exists());
    let asked = fs::read_to_string(copy.join(".git/config")).unwrap();
    assert!(asked.contains("[submodule \"api\"]"), "{asked}");

    let checkout = cloned_location(
        &serde_json::from_value(posix_loc(tmp.path())).unwrap(),
        "copy",
    );
    assert!(has_submodules(&checkout));
    download_submodules(&checkout, &[("GIT_ALLOW_PROTOCOL", "file")]).unwrap();
    assert!(copy.join("api/README.md").is_file());
}

#[test]
fn built_in_worktrees_live_in_the_users_folder_not_the_data_root() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, _) = make_service(&tmp.path().join("data"));
    let home = tmp.path().join("home").join(".poracode");
    svc.set_worktree_home(home.clone());
    let add = |branch: &str, path: Option<&Path>| {
        let mut payload = json!({
            "projectLocation": posix_loc(&repo),
            "branch": branch,
            "createBranch": true,
            "startPoint": "main",
        });
        if let Some(path) = path {
            payload["path"] = json!(path.to_string_lossy());
        }
        let added = svc.dispatch("gitAddWorktree", &payload).unwrap();
        PathBuf::from(added["path"].as_str().unwrap())
    };
    let current = add("fresh", None);
    assert!(current.starts_with(home.join("worktrees")), "{current:?}");
    let older = add("older", Some(&tmp.path().join("data/worktrees/older")));

    // Orphan cleanup still covers what earlier builds left in the data root.
    svc.dispatch(
        "gitPruneWorktrees",
        &json!({ "projectLocation": posix_loc(&repo), "activeWorktreePaths": [] }),
    )
    .unwrap();
    assert!(!current.exists());
    assert!(!older.exists());
    svc.clean_shutdown();
}

#[test]
fn an_unforced_worktree_removal_closes_what_runs_inside_first() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let closed = Arc::new(Mutex::new(Vec::<String>::new()));
    let svc = GitWorkspaceService::new(tmp.path().join("data"), Arc::new(EventBus::new()), {
        let closed = Arc::clone(&closed);
        move |path| {
            closed.lock().unwrap().push(path.to_owned());
            Ok(())
        }
    });
    let added = svc
        .dispatch(
            "gitAddWorktree",
            &json!({
                "projectLocation": posix_loc(&repo),
                "branch": "tidy",
                "createBranch": true,
                "startPoint": "main",
            }),
        )
        .unwrap();
    let path = added["path"].as_str().unwrap();
    svc.dispatch(
        "gitRemoveWorktree",
        &json!({ "projectLocation": posix_loc(&repo), "path": path, "force": false }),
    )
    .unwrap();
    assert_eq!(closed.lock().unwrap().len(), 1);
    svc.clean_shutdown();

    let wsl: ProjectLocation = serde_json::from_value(json!({
        "kind": "wsl",
        "distro": "Ubuntu",
        "linuxPath": "/home/me/repo",
        "uncPath": "",
    }))
    .unwrap();
    assert_eq!(
        super::worktrees::worktree_process_paths(&wsl, "/mnt/c/trees/a"),
        [r"\\wsl.localhost\Ubuntu\mnt\c\trees\a", r"C:\trees\a"]
    );
}

#[test]
fn glob_braces_name_alternatives() {
    let matches = |pattern: &str, match_base: bool, path: &str| {
        super::search::compile_glob_matcher(&[pattern.to_owned()], match_base)(path)
    };
    assert!(matches("**/*.{png,jpg}", false, "art/logo.jpg"));
    assert!(!matches("**/*.{png,jpg}", false, "art/logo.gif"));
    assert!(matches(".env.{local,development}", true, "app/.env.local"));
    assert!(matches("{src,test}/{a,b{1..3}}.rs", false, "test/b2.rs"));
    // A negation covers every alternative at once.
    assert!(!matches("!{a,b}.md", false, "b.md"));
    assert!(matches("!{a,b}.md", false, "c.md"));
    // Without a comma or a range there is nothing to expand.
    assert!(matches("{id}.ts", false, "{id}.ts"));
}

#[test]
fn tree_search_ignores_accents_and_a_missing_folder_reads_as_missing() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    // Decomposed, as some filesystems hand names back.
    fs::write(repo.join("Re\u{301}sume\u{301}.md"), "cv").unwrap();
    let (svc, _) = make_service(tmp.path());
    let loc = posix_loc(&repo);
    for query in ["resume", "r\u{e9}sum\u{e9}"] {
        let found = svc
            .dispatch(
                "searchProjectTree",
                &json!({ "projectLocation": loc, "query": query, "limit": 10 }),
            )
            .unwrap();
        assert_eq!(
            found["entries"].as_array().unwrap().len(),
            1,
            "{query}: {found}"
        );
    }
    let read = svc
        .dispatch(
            "readAbsoluteFile",
            &json!({ "projectLocation": loc, "absolutePath": "src/removed-dir/file.ts" }),
        )
        .unwrap();
    assert_eq!(read, json!({ "status": "missing" }));
    svc.clean_shutdown();
}

#[test]
fn experiments_snapshot_stats_and_removal() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, _) = make_service(tmp.path());
    let loc = posix_loc(&repo);

    let base_commit = exec_git(
        &ProjectLocation::Posix {
            path: repo.to_string_lossy().into_owned(),
            remote_server_id: None,
        },
        &["rev-parse", "HEAD"],
    )
    .unwrap()
    .trim()
    .to_owned();

    let created = svc
        .dispatch(
            "createExperimentWorktrees",
            &json!({
                "projectLocation": loc,
                "sourceBranch": "main",
                "baseCommit": base_commit,
                "candidates": [
                    { "threadId": "t1", "branch": "exp/cand-1", "ownerToken": "tok-1" },
                    { "threadId": "t2", "branch": "exp/cand-2", "ownerToken": "tok-2" },
                ],
            }),
        )
        .unwrap();
    let cands = created["candidates"].as_array().unwrap();
    assert_eq!(cands.len(), 2);
    let p1 = cands[0]["path"].as_str().unwrap().to_owned();
    let p2 = cands[1]["path"].as_str().unwrap().to_owned();

    let owner = svc
        .dispatch(
            "gitGetWorktreeOwner",
            &json!({ "projectLocation": loc, "branch": "exp/cand-1" }),
        )
        .unwrap();
    assert_eq!(owner["ownerToken"], json!("tok-1"));

    fs::write(Path::new(&p1).join("README.md"), "# Candidate 1\nextra\n").unwrap();
    fs::write(Path::new(&p2).join("extra.rs"), "pub fn two() {}\n").unwrap();

    let stats = svc
        .dispatch(
            "getExperimentCandidateStats",
            &json!({ "projectLocation": posix_loc(Path::new(&p2)), "baseRef": base_commit }),
        )
        .unwrap();
    assert_eq!(stats["files"], json!(1));
    assert_eq!(stats["insertions"], json!(1));

    let snapshot = svc
        .dispatch(
            "captureExperimentSnapshot",
            &json!({
                "experimentId": "exp-1",
                "projectLocation": loc,
                "baseCommit": base_commit,
                "candidates": [
                    { "threadId": "t1", "branch": "exp/cand-1", "ownerToken": "tok-1", "worktreePath": p1 },
                    { "threadId": "t2", "branch": "exp/cand-2", "ownerToken": "tok-2", "worktreePath": p2 },
                ],
            }),
        )
        .unwrap();
    assert!(!snapshot["hash"].as_str().unwrap().is_empty());
    assert_eq!(snapshot["candidates"].as_array().unwrap().len(), 2);

    let removed = svc
        .dispatch(
            "removeExperimentWorktrees",
            &json!({
                "projectLocation": loc,
                "candidates": [
                    { "threadId": "t1", "branch": "exp/cand-1", "ownerToken": "tok-1", "worktreePath": p1 },
                    { "threadId": "t2", "branch": "exp/cand-2", "ownerToken": "tok-2", "worktreePath": p2 },
                ],
            }),
        )
        .unwrap();
    assert!(
        removed["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .all(|c| c.get("error").is_none())
    );
    svc.clean_shutdown();
}

#[test]
fn thread_transfer_export_and_import_git() {
    let tmp = TempDir::new().unwrap();
    let src_repo = tmp.path().join("src_repo");
    let dst_repo = tmp.path().join("dst_repo");
    fs::create_dir_all(&src_repo).unwrap();
    fs::create_dir_all(&dst_repo).unwrap();
    init_git_repo(&src_repo);

    // Clone src into dst so they share initial history
    let clone_out = Command::new("git")
        .args([
            "clone",
            "-c",
            "core.autocrlf=false",
            src_repo.to_string_lossy().as_ref(),
            dst_repo.to_string_lossy().as_ref(),
        ])
        .output()
        .unwrap();
    assert!(clone_out.status.success());

    let (svc, _) = make_service(tmp.path());
    let src_loc = posix_loc(&src_repo);
    let dst_loc = posix_loc(&dst_repo);

    // Make a new commit + dirty file on src
    fs::write(src_repo.join("README.md"), "# Updated on src\n").unwrap();
    let c_out = Command::new("git")
        .args(["commit", "-am", "src change"])
        .current_dir(&src_repo)
        .output()
        .unwrap();
    assert!(c_out.status.success());
    fs::write(src_repo.join("untracked.txt"), "wip\n").unwrap();

    let inspected = svc
        .dispatch(
            "threadTransferInspectGit",
            &json!({ "projectLocation": src_loc }),
        )
        .unwrap();
    assert_eq!(inspected["repository"], json!(true));
    assert_eq!(inspected["changedFiles"], json!(1));

    let haves = svc
        .dispatch(
            "threadTransferGitHaves",
            &json!({ "projectLocation": dst_loc }),
        )
        .unwrap();
    assert_eq!(haves["repository"], json!(true));

    let bundle_path = tmp.path().join("transfer.bundle");
    let exported = svc
        .dispatch(
            "threadTransferExportGit",
            &json!({
                "projectLocation": src_loc,
                "transferId": "transfer-1234",
                "haves": haves["haves"],
                "bundlePath": bundle_path.to_string_lossy(),
            }),
        )
        .unwrap();
    assert!(exported["bundleBytes"].as_u64().unwrap() > 0);
    assert!(exported["worktreeCommit"].as_str().is_some());

    let imported = svc
        .dispatch(
            "threadTransferImportGit",
            &json!({
                "projectLocation": dst_loc,
                "transferId": "transfer-1234",
                "bundlePath": bundle_path.to_string_lossy(),
                "git": {
                    "branch": exported["branch"],
                    "head": exported["head"],
                    "worktreeCommit": exported["worktreeCommit"],
                    "basis": exported["basis"],
                    "changedFiles": exported["changedFiles"],
                },
            }),
        )
        .unwrap();
    let imported_wt = PathBuf::from(imported["worktreePath"].as_str().unwrap());
    assert_eq!(
        fs::read_to_string(imported_wt.join("untracked.txt")).unwrap(),
        "wip\n"
    );

    // A commit the target never received refuses the move in catalog words.
    let refused = svc
        .dispatch(
            "threadTransferImportGit",
            &json!({
                "projectLocation": dst_loc,
                "transferId": "transfer-5678",
                "git": {
                    "head": "0123456789012345678901234567890123456789",
                    "basis": [],
                    "changedFiles": 0,
                },
            }),
        )
        .unwrap_err();
    assert_eq!(refused, TRANSFER_HISTORY_MISSING);
    svc.clean_shutdown();
}

#[test]
fn merge_to_source_and_entry_mutations_and_browse() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, _) = make_service(tmp.path());
    let loc = posix_loc(&repo);

    // Browse host directory
    let browsed = svc
        .dispatch(
            "browseHostDirectory",
            &json!({ "path": tmp.path().to_string_lossy() }),
        )
        .unwrap();
    assert!(
        browsed["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["name"] == json!("repo"))
    );

    // External file read/write + rename/move/delete
    let ext_path = tmp.path().join("external.txt");
    fs::write(&ext_path, "ext\r\n").unwrap();
    let ext_read = svc
        .dispatch(
            "readExternalFile",
            &json!({ "projectLocation": loc, "absolutePath": ext_path.to_string_lossy() }),
        )
        .unwrap();
    assert_eq!(ext_read["lineEnding"], json!("crlf"));
    svc.dispatch(
        "writeExternalFile",
        &json!({
            "projectLocation": loc,
            "absolutePath": ext_path.to_string_lossy(),
            "content": "next\nline",
            "baseModifiedAtMs": ext_read["modifiedAtMs"],
        }),
    )
    .unwrap();
    assert_eq!(fs::read_to_string(&ext_path).unwrap(), "next\r\nline");

    svc.dispatch(
        "createProjectEntry",
        &json!({ "projectLocation": loc, "path": "dir/a.txt", "type": "file" }),
    )
    .unwrap();
    svc.dispatch(
        "renameProjectEntry",
        &json!({ "projectLocation": loc, "path": "dir/a.txt", "nextName": "b.txt" }),
    )
    .unwrap();
    svc.dispatch(
        "moveProjectEntry",
        &json!({ "projectLocation": loc, "path": "dir/b.txt", "nextParentPath": "" }),
    )
    .unwrap();
    assert!(repo.join("b.txt").is_file());
    svc.dispatch(
        "deleteProjectEntry",
        &json!({ "projectLocation": loc, "path": "b.txt" }),
    )
    .unwrap();
    assert!(!repo.join("b.txt").exists());
    svc.dispatch(
        "deleteProjectEntry",
        &json!({ "projectLocation": loc, "path": "dir" }),
    )
    .unwrap();

    // Snapshot & mergeToSource
    let snap = svc
        .dispatch("gitProjectSnapshot", &json!({ "projectLocation": loc }))
        .unwrap();
    assert_eq!(snap["status"]["isRepo"], json!(true));
    assert!(!snap["worktrees"].as_array().unwrap().is_empty());

    let wt = svc
        .dispatch(
            "gitAddWorktree",
            &json!({
                "projectLocation": loc,
                "branch": "merge-feat",
                "createBranch": true,
                "startPoint": "main",
            }),
        )
        .unwrap();
    let wt_path = wt["path"].as_str().unwrap();
    let wt_loc = posix_loc(Path::new(wt_path));
    fs::write(Path::new(wt_path).join("feature.txt"), "feat\n").unwrap();
    svc.dispatch(
        "gitCommit",
        &json!({ "projectLocation": wt_loc, "message": "feature commit", "addAll": true }),
    )
    .unwrap();

    let merged = svc
        .dispatch(
            "gitMergeToSource",
            &json!({
                "projectLocation": loc,
                "worktreeLocation": wt_loc,
                "worktreeBranch": "merge-feat",
                "sourceBranch": "main",
            }),
        )
        .unwrap();
    assert_eq!(merged["merged"], json!(true));
    assert_eq!(merged["fastForward"], json!(true));
    assert!(repo.join("feature.txt").is_file());

    svc.dispatch(
        "gitRemoveWorktree",
        &json!({ "projectLocation": loc, "path": wt_path, "force": true, "deleteBranch": true }),
    )
    .unwrap();
    svc.clean_shutdown();
}

#[cfg(windows)]
#[test]
fn only_worktree_checkout_overrides_inherited_git_priority() {
    use super::super::binary_exec::CREATE_NO_WINDOW;
    use windows::Win32::System::Threading::NORMAL_PRIORITY_CLASS;

    let flags = |args: &[&str]| git_creation_flags(classify_git_process(args));
    assert_eq!(
        flags(&[
            "worktree",
            "add",
            "--no-track",
            "-b",
            "feature",
            "path",
            "main"
        ]),
        CREATE_NO_WINDOW | NORMAL_PRIORITY_CLASS.0
    );
    assert_eq!(flags(&["worktree", "list"]), CREATE_NO_WINDOW);
    assert_eq!(flags(&["status", "--porcelain"]), CREATE_NO_WINDOW);
    assert_eq!(flags(&["fetch", "origin"]), CREATE_NO_WINDOW);
}

#[cfg(windows)]
#[test]
fn windows_git_wait_reports_exit_and_reaps_timed_out_child() {
    let mut quick = Command::new("cmd.exe")
        .args(["/d", "/c", "exit 7"])
        .spawn()
        .unwrap();
    let status = super::wait_child_with_timeout(&mut quick, Duration::from_secs(10), false);
    assert!(matches!(status, Ok(status) if status.code() == Some(7)));

    let mut slow = Command::new("ping.exe")
        .args(["-n", "30", "127.0.0.1"])
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let result = super::wait_child_with_timeout(&mut slow, Duration::from_millis(50), false);
    assert!(matches!(result, Err(super::ChildWaitError::TimedOut)));
    assert!(slow.try_wait().unwrap().is_some());
}

#[cfg(unix)]
#[test]
fn run_command_bounded_kills_descendant_process_group_on_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let started = Instant::now();
    let err = run_command_bounded(
        super::super::binary_exec::hidden_command("sh"),
        &["-c".to_owned(), "sleep 10 & wait".to_owned()],
        dir.path(),
        &[],
        None,
        Duration::from_millis(80),
        64 * 1024,
    )
    .expect_err("expected timeout");
    assert!(
        err.message.contains("timed out"),
        "unexpected error: {}",
        err.message
    );
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "timeout hung on grandchild holding pipes: {:?}",
        started.elapsed()
    );
}

#[test]
fn read_untracked_insertions_streams_text_binary_and_large_files() {
    let tmp = TempDir::new().unwrap();
    let (svc, _) = make_service(tmp.path());
    let loc = ProjectLocation::Posix {
        path: tmp.path().to_string_lossy().into_owned(),
        remote_server_id: None,
    };
    let root = svc.contained_root(&loc).ok();
    let root = root.as_ref();

    // Empty file -> 0 insertions
    fs::write(tmp.path().join("empty.txt"), b"").unwrap();
    assert_eq!(svc.read_untracked_insertions(&loc, root, "empty.txt"), 0);

    // Trailing newline and non-trailing newline across >8 KiB chunks
    fs::write(tmp.path().join("two.txt"), "a\nb\n").unwrap();
    assert_eq!(svc.read_untracked_insertions(&loc, root, "two.txt"), 2);

    fs::write(tmp.path().join("no_eol.txt"), "a\nb\nc").unwrap();
    assert_eq!(svc.read_untracked_insertions(&loc, root, "no_eol.txt"), 3);

    // Multi-chunk text file (> 16 KiB)
    let mut big_text = String::new();
    for i in 0..1000 {
        big_text.push_str(&format!("line {i:04} padding_text_for_chunking\n"));
    }
    fs::write(tmp.path().join("multi_chunk.txt"), &big_text).unwrap();
    assert_eq!(
        svc.read_untracked_insertions(&loc, root, "multi_chunk.txt"),
        1000
    );

    // Early NUL byte -> treated as binary (0)
    let mut bin = b"line1\nline2\n".to_vec();
    bin.push(0);
    bin.extend_from_slice(b"line3\n");
    fs::write(tmp.path().join("bin.dat"), &bin).unwrap();
    assert_eq!(svc.read_untracked_insertions(&loc, root, "bin.dat"), 0);

    // Large file exceeding MAX_UNTRACKED_LINE_COUNT_BYTES -> skipped (0)
    let oversized = vec![b'x'; MAX_UNTRACKED_LINE_COUNT_BYTES + 128];
    fs::write(tmp.path().join("oversized.txt"), &oversized).unwrap();
    assert_eq!(
        svc.read_untracked_insertions(&loc, root, "oversized.txt"),
        0
    );
    // Also verify direct helper caps at custom max_bytes
    assert_eq!(
        count_untracked_file_insertions(&tmp.path().join("multi_chunk.txt"), 1024),
        0
    );

    svc.clean_shutdown();
}

#[test]
fn only_a_failed_fetch_of_an_existing_remote_warns_about_it() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, _) = make_service(tmp.path());
    let fetch = || svc.handle_git_fetch(&json!({ "projectLocation": posix_loc(&repo) }));
    let warned = || !svc.fetch_problems.lock().unwrap().is_empty();

    let git = |args: &[&str]| {
        let run = Command::new("git").args(args).current_dir(&repo).output();
        assert!(run.expect("run git").status.success(), "git {args:?}");
    };

    let missing = tmp.path().join("missing").to_string_lossy().into_owned();
    git(&["remote", "add", "origin", &missing]);
    fetch().expect_err("the remote does not exist");
    assert!(warned());

    git(&["remote", "remove", "origin"]);
    fetch().expect("nothing to fetch");
    assert!(!warned(), "the remote is gone, and so is its warning");

    // Git fails before it reaches any remote.
    std::fs::write(repo.join(".git/config"), "[broken").unwrap();
    fetch().expect_err("the configuration is unreadable");
    assert!(!warned());
    svc.clean_shutdown();
}

#[test]
fn a_background_fetch_ends_with_the_service() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    init_git_repo(&repo);
    // A remote that accepts the connection and never answers.
    let remote = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("git://{}/slow.git", remote.local_addr().unwrap());
    let added = Command::new("git")
        .args(["remote", "add", "origin", &url])
        .current_dir(&repo)
        .status();
    assert!(added.unwrap().success());

    let (svc, _) = make_service(tmp.path());
    let payload = json!({ "projectLocation": posix_loc(&repo), "background": true });
    thread::scope(|scope| {
        let fetch = scope.spawn(|| svc.handle_git_fetch(&payload));
        let (mut connection, _) = remote.accept().unwrap();
        connection
            .set_read_timeout(Some(GIT_NETWORK_TIMEOUT / 2))
            .unwrap();
        svc.stop_background();
        // The connection closes when the process holding it is gone, long before
        // the fetch would time out.
        let closed = connection.read_to_end(&mut Vec::new());
        let waiting = [std::io::ErrorKind::WouldBlock, std::io::ErrorKind::TimedOut];
        assert!(
            !closed.is_err_and(|error| waiting.contains(&error.kind())),
            "git kept running"
        );
        fetch.join().unwrap().expect_err("the fetch was ended");
    });
    svc.clean_shutdown();
}

#[test]
fn lock_map_and_fetch_problems_prune_idle_and_bounded_entries() {
    let tmp = TempDir::new().unwrap();
    let (svc, _) = make_service(tmp.path());

    let pinned = acquire_keyed_lock(&svc.repo_locks, "pinned-key".to_owned());
    for i in 0..(LOCK_MAP_PRUNE_THRESHOLD + 25) {
        let guard = acquire_keyed_lock(&svc.repo_locks, format!("idle-{i}"));
        drop(guard);
    }
    {
        let map = svc.repo_locks.lock().unwrap();
        assert!(
            map.len() <= LOCK_MAP_PRUNE_THRESHOLD,
            "expected idle locks pruned, got len {}",
            map.len()
        );
        assert!(map.contains_key("pinned-key"), "in-use lock must remain");
    }
    drop(pinned);

    for i in 0..(MAX_FETCH_PROBLEMS + 30) {
        let loc = ProjectLocation::Posix {
            path: format!("/tmp/repo-{i}"),
            remote_server_id: None,
        };
        svc.record_fetch_problem(&loc, "origin", "auth failed");
    }
    {
        let problems = svc.fetch_problems.lock().unwrap();
        assert_eq!(problems.len(), MAX_FETCH_PROBLEMS);
    }
    svc.clean_shutdown();
}

#[cfg(unix)]
#[test]
fn helper_manager_reaps_idle_daemon_without_zombie() {
    let manager = HelperManager::with_idle_timeout(Duration::from_millis(50));
    let mut child = Command::new("sh")
        .args(["-c", "sleep 30"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    {
        let mut st = manager.state.lock().unwrap();
        st.daemon = Some(HelperDaemon {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: 1,
            last_used: Instant::now(),
        });
    }
    manager.ensure_reaper_started();

    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if manager.state.lock().unwrap().daemon.is_none() {
            break;
        }
        thread::sleep(Duration::from_millis(15));
    }
    assert!(
        manager.state.lock().unwrap().daemon.is_none(),
        "expected idle helper daemon to be reaped"
    );
    manager.shutdown();
}

#[test]
fn one_client_cannot_end_the_watches_of_another() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, _) = make_service(tmp.path());
    let call = |method: &str, owner: &str, extra: Value| {
        let mut payload = json!({ "projectId": "p", "watchOwner": owner });
        for (key, value) in extra.as_object().unwrap() {
            payload[key] = value.clone();
        }
        svc.dispatch(method, &payload).unwrap();
    };
    let watched = || svc.watches.lock().unwrap().registered.contains_key("p");
    let paths = || {
        let watches = svc.watches.lock().unwrap();
        let watch = watches.local.get("p").unwrap();
        let mut paths: Vec<String> = watch.paths.values().flatten().cloned().collect();
        paths.sort();
        paths
    };
    let root = json!({ "projectLocation": posix_loc(&repo) });
    call("gitWatchProject", "one", root.clone());
    call("gitWatchProject", "two", root);
    call(
        "gitWatchWorktrees",
        "one",
        json!({ "worktreePaths": ["/a"] }),
    );
    call(
        "gitWatchWorktrees",
        "two",
        json!({ "worktreePaths": ["/b"] }),
    );
    assert_eq!(paths(), ["/a", "/b"]);

    call("gitUnwatchProject", "one", json!({}));
    assert!(watched());
    assert_eq!(paths(), ["/b"]);

    svc.retain_watch_owners(|owner| owner != "two");
    assert!(!watched());
    assert!(svc.watches.lock().unwrap().local.is_empty());
}

#[test]
fn wsl_paths_open_through_the_distro_share() {
    let wsl = ProjectLocation::Wsl {
        distro: "Ubuntu".to_owned(),
        linux_path: "/home/me/app".to_owned(),
        unc_path: r"\\wsl.localhost\Ubuntu\home\me\app".to_owned(),
        remote_server_id: None,
    };
    assert_eq!(
        wsl.host_path("/home/me/.config/tool.toml"),
        PathBuf::from(r"\\wsl.localhost\Ubuntu\home\me\.config\tool.toml")
    );
    assert_eq!(
        wsl.host_path("/mnt/c/notes/a.txt"),
        PathBuf::from(r"C:\notes\a.txt")
    );
    let posix = ProjectLocation::Posix {
        path: "/srv/app".to_owned(),
        remote_server_id: None,
    };
    assert_eq!(posix.host_path("/etc/hosts"), PathBuf::from("/etc/hosts"));
}

#[test]
fn a_failed_fetch_does_not_pull_an_outdated_source_branch() {
    let tmp = TempDir::new().unwrap();
    let (upstream, clone) = (tmp.path().join("upstream"), tmp.path().join("clone"));
    fs::create_dir(&upstream).unwrap();
    init_git_repo(&upstream);
    let git = |cwd: &Path, args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        assert!(out.status.success(), "{args:?}: {out:?}");
        String::from_utf8(out.stdout).unwrap()
    };
    git(
        tmp.path(),
        &["clone", "-q", &upstream.to_string_lossy(), "clone"],
    );
    git(&clone, &["config", "user.name", "Test User"]);
    git(&clone, &["config", "user.email", "test@example.com"]);
    git(&clone, &["switch", "-q", "-c", "feature"]);
    fs::write(upstream.join("new.txt"), "new\n").unwrap();
    git(&upstream, &["add", "."]);
    git(&upstream, &["commit", "-q", "-m", "newer"]);
    git(&clone, &["fetch", "-q"]);
    fs::write(clone.join("README.md"), "local edit\n").unwrap();
    let (svc, _) = make_service(tmp.path());
    let head = git(&clone, &["rev-parse", "HEAD"]);
    let pull = || {
        svc.dispatch(
            "gitPullFromSource",
            &json!({
                "worktreeLocation": posix_loc(&clone),
                "sourceBranch": "main",
                "preserveLocalChanges": true,
            }),
        )
        .unwrap()
    };

    fs::rename(&upstream, tmp.path().join("gone")).unwrap();
    let reply = pull();
    assert_eq!(reply["merged"], false, "{reply}");
    assert!(reply["error"].is_string(), "{reply}");
    assert_eq!(git(&clone, &["rev-parse", "HEAD"]), head);
    // Nothing was stashed for a pull that never started.
    assert_eq!(
        fs::read_to_string(clone.join("README.md")).unwrap(),
        "local edit\n"
    );
    assert!(reply.get("stashPreserved").is_none(), "{reply}");

    fs::rename(tmp.path().join("gone"), &upstream).unwrap();
    let reply = pull();
    assert_eq!(reply["merged"], true, "{reply}");
    assert!(clone.join("new.txt").is_file());
}

#[cfg(unix)]
#[test]
fn copying_a_folder_keeps_its_links() {
    let tmp = TempDir::new().unwrap();
    let (src, dst) = (tmp.path().join("src"), tmp.path().join("dst"));
    fs::create_dir(&src).unwrap();
    fs::write(src.join("file"), "x").unwrap();
    std::os::unix::fs::symlink("file", src.join("link")).unwrap();
    std::os::unix::fs::symlink("missing/target", src.join("dangling")).unwrap();
    copy_dir_recursive_no_overwrite(&src, &dst).unwrap();
    assert_eq!(fs::read_link(dst.join("link")).unwrap(), Path::new("file"));
    assert_eq!(
        fs::read_link(dst.join("dangling")).unwrap(),
        Path::new("missing/target")
    );
}

/// Windows needs a privilege to create links. Without it a move must fail
/// with the source intact.
#[cfg(windows)]
#[test]
fn a_folder_whose_link_cannot_be_copied_is_not_removed() {
    let tmp = TempDir::new().unwrap();
    let (src, target) = (tmp.path().join("src"), tmp.path().join("target"));
    fs::create_dir(&src).unwrap();
    fs::create_dir(&target).unwrap();
    let linked = super::super::binary_exec::hidden_command("cmd")
        .args(["/c", "mklink", "/J"])
        .arg(src.join("junction"))
        .arg(&target)
        .status()
        .unwrap();
    assert!(linked.success());
    let dst = tmp.path().join("dst");
    match copy_dir_recursive_no_overwrite(&src, &dst) {
        Ok(()) => assert!(fs::symlink_metadata(dst.join("junction")).is_ok()),
        Err(err) => assert!(err.contains("Failed to copy link"), "{err}"),
    }
}

#[cfg(unix)]
#[test]
fn hooks_find_tools_from_the_login_shell_path() {
    let captured = crate::native_supervisor::detection::binary::parse_login_env(
        "motd\n__PORACODE_ENV_START__\nPATH=/login/bin:/usr/bin\nBASH_FUNC_x%%=() {\n__PORACODE_ENV_END__\nPATH=/late\n",
    );
    assert_eq!(captured.len(), 1);
    assert_eq!(captured["PATH"], "/login/bin:/usr/bin");
}

/// `PORACODE_TEST_BLOOD_RESOURCES` names a disposable resources folder whose
/// `poracode-wslexec` images do not start but match their manifest.
#[cfg(windows)]
#[test]
#[ignore = "requires PORACODE_TEST_WSL_DISTRO, PORACODE_WSL_HELPERS_DIR and PORACODE_TEST_BLOOD_RESOURCES"]
fn a_selected_wsl_program_that_does_not_start_gives_way_to_rust() {
    let distro = std::env::var("PORACODE_TEST_WSL_DISTRO").unwrap();
    let resources = PathBuf::from(std::env::var("PORACODE_TEST_BLOOD_RESOURCES").unwrap());
    let plan = poracode_hello::backend::Selection::resolve(Some(resources), true, None);
    assert!(plan.active(), "{}", plan.status());
    crate::helper_backend::activate(plan).unwrap();
    let selected = |distro| {
        ["linux-x64", "linux-arm64"]
            .map(|target| crate::helper_backend::selected_wsl_path(distro, "wslexec", target))
            .iter()
            .all(Option::is_some)
    };
    assert!(selected(&distro));
    let (code, stdout, _) = wsl_commands::run_git(
        &distro,
        "/",
        &["--version".to_owned()],
        &[],
        &GitExecOptions::default(),
    )
    .expect("a connection")
    .unwrap();
    assert!(code.success() && stdout.starts_with("git version"));
    assert!(!selected(&distro));
    assert!(selected("another"));
}

#[cfg(windows)]
#[test]
#[ignore = "requires a WSL distro named by PORACODE_TEST_WSL_DISTRO"]
fn wsl_checkpoints_leave_the_staged_changes_alone() {
    let distro = std::env::var("PORACODE_TEST_WSL_DISTRO").unwrap();
    let linux_path = format!("/tmp/poracode-checkpoint-{}", Uuid::new_v4());
    struct Cleanup(String, String);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = super::super::binary_exec::hidden_command("wsl.exe")
                .args(["-d", &self.0, "--exec", "rm", "-rf", "--", &self.1])
                .status();
        }
    }
    let _cleanup = Cleanup(distro.clone(), linux_path.clone());
    let sh = |script: &str| {
        let out = super::super::binary_exec::hidden_command("wsl.exe")
            .args(["-d", &distro, "--exec", "bash", "-c", script, "bash"])
            .arg(&linux_path)
            .output()
            .unwrap();
        assert!(out.status.success(), "{script}: {out:?}");
        String::from_utf8(out.stdout).unwrap()
    };
    sh(
        "mkdir \"$1\" && cd \"$1\" && git init -q -b main && git config user.name T \
        && git config user.email t@example.com && printf 1 > staged && printf 1 > edited \
        && git add . && git commit -qm init && printf 2 > staged && git add staged \
        && printf 2 > edited && printf new > untracked && mkdir -p .git/hooks \
        && printf '#!/bin/sh\\nprintf %s \"$PATH\" > hook-path\\n' > .git/hooks/pre-commit \
        && chmod +x .git/hooks/pre-commit",
    );
    let status = "cd \"$1\" && git status --porcelain=v1";
    let before = sh(status);
    let location = json!({
        "kind": "wsl",
        "distro": distro,
        "linuxPath": linux_path,
        "uncPath": location_unc_path(&distro, &linux_path),
    });
    let tmp = TempDir::new().unwrap();
    let (svc, _) = make_service(tmp.path());
    let checkpoint = svc.dispatch(
        "createFileCheckpoint",
        &json!({
            "threadId": "thread",
            "checkpointItemId": "item",
            "projectLocation": location,
        }),
    );
    let after = sh(status);
    let leftovers = sh("cd \"$1\" && ls -A .git | grep -c 'index.poracode' || true");
    let commit = checkpoint
        .as_ref()
        .ok()
        .and_then(|reply| reply["checkpoint"]["commit"].as_str())
        .unwrap_or_default()
        .to_owned();
    let files = sh(&format!("cd \"$1\" && git ls-tree --name-only {commit}"));
    let external = svc.dispatch(
        "readExternalFile",
        &json!({
            "projectLocation": location,
            "absolutePath": format!("{linux_path}/untracked"),
        }),
    );
    svc.dispatch(
        "gitCommit",
        &json!({ "projectLocation": location, "message": "from host" }),
    )
    .unwrap();
    let hook_path = sh("cat \"$1/hook-path\"");
    assert_eq!(before, after, "{checkpoint:?}");
    assert_eq!(leftovers.trim(), "0");
    assert_eq!(
        files.lines().collect::<Vec<_>>(),
        ["edited", "staged", "untracked"]
    );
    assert_eq!(external.unwrap()["content"], "new");
    assert!(hook_path.contains(".local/bin"), "{hook_path}");
}

#[test]
fn a_project_snapshot_reports_pull_request_availability_from_the_remote() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, _) = make_service(tmp.path());
    let forges = crate::native_supervisor::forges::ForgeService::new(tmp.path().to_path_buf());
    let payload = json!({ "projectLocation": posix_loc(&repo), "includeGhCheck": true });
    let available = || {
        svc.handle_git_project_snapshot(&payload, Some(&forges))
            .unwrap()["ghAvailable"]
            .clone()
    };

    assert_eq!(available(), json!(false), "there is no remote");
    let added = Command::new("git")
        .args(["remote", "add", "origin", "https://gitlab.com/acme/app.git"])
        .current_dir(&repo)
        .status()
        .unwrap();
    assert!(added.success());
    // Needs no `gh`.
    assert_eq!(available(), json!(true));
}

#[test]
fn a_background_fetch_failure_carries_no_credential_to_the_log_or_the_status() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let added = Command::new("git")
        .args(["remote", "add", "origin", "./missing?token=SECRET123"])
        .current_dir(&repo)
        .status()
        .unwrap();
    assert!(added.success());
    let (svc, _) = make_service(tmp.path());

    let error = svc
        .handle_git_fetch(&json!({
            "projectLocation": posix_loc(&repo),
            "remote": "origin",
            "background": true,
        }))
        .unwrap_err();

    assert!(error.contains("<redacted>"), "{error}");
    assert!(!error.contains("SECRET123"), "{error}");
    let problems = svc.fetch_problems.lock().unwrap();
    let message = &problems.values().next().unwrap().message;
    assert!(message.starts_with("fatal:"), "{message}");
    assert!(!message.contains("SECRET123"), "{message}");
}

#[test]
fn git_on_an_untrusted_repository_uses_no_user_configuration_hooks_or_local_transport() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let marker = tmp.path().join("hook-ran");
    let hook = repo.join(".git/hooks/post-checkout");
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    let script = format!(
        "#!/bin/sh\ntouch '{}'\n",
        marker.to_string_lossy().replace('\\', "/")
    );
    fs::write(&hook, script).unwrap();
    #[cfg(unix)]
    fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();

    super::exec_git_untrusted(&repo, &["checkout", "-q", "-b", "other"]).unwrap();
    assert!(!marker.exists(), "a repository hook ran");

    let settings = super::exec_git_untrusted(&repo, &["config", "--list", "--show-scope"]).unwrap();
    assert!(
        settings
            .lines()
            .all(|line| line.starts_with("local\t") || line.starts_with("command\t")),
        "user or system configuration was read"
    );

    let source = url::Url::from_directory_path(&repo).unwrap().to_string();
    let target = tmp.path().join("clone");
    let refused = super::exec_git_untrusted(
        tmp.path(),
        &["clone", "-q", "--", &source, &target.to_string_lossy()],
    )
    .unwrap_err();
    assert!(refused.contains("not allowed"), "{refused}");
}

/// Clients translate a host refusal only when it is exactly a catalog string.
#[test]
fn a_refused_pull_and_merge_speak_the_message_catalog() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    init_git_repo(&repo);
    fs::write(repo.join("README.md"), "local edit\n").unwrap();
    let (svc, _) = make_service(tmp.path());

    let reply = svc
        .dispatch(
            "gitPullFromSource",
            &json!({ "worktreeLocation": posix_loc(&repo), "sourceBranch": "main" }),
        )
        .unwrap();

    assert_eq!(
        reply["error"],
        "Local changes need to be stashed before pulling from main"
    );
    let catalog = include_str!("../../../../../src/shared/messages.ts");
    for message in [
        "Local changes need to be stashed before pulling from {branch}",
        "Pull did not complete. Your local changes remain in a Poracode stash.",
        "Re-applying local changes has conflicts",
        "Merge has conflicts",
        "Experiment candidate no longer descends from its frozen base commit",
        "Experiment judge returned an invalid response shape",
        "This project has no supported source-host remote.",
        "A review or comment body is required.",
        "Cannot create a default worktree path without a branch name",
        "Unable to resolve branch tips for fast-forward merge",
        "Failed to record frozen source metadata: {detail}. Rollback left {rollback}",
        "worktree at {path}: {detail}",
        "branch {branch}: {detail}",
        "This comment changed while you were editing it. Refresh before saving.",
        "The source host omitted this file's diff content. Open the review on its source host.",
        "The pull request head changed or is unavailable. Refresh and review it before merging.",
        "The changes are too large to move ({size}). Commit or ignore large files first.",
        "No free branch name is left for {branch}.",
        TRANSFER_HISTORY_MISSING,
        TRANSFER_TARGET_NOT_GIT,
        TRANSFER_NO_COMMITS,
        TRANSFER_UNSUPPORTED_LOCATION,
        TRANSFER_BRANCH_INVALID,
    ] {
        assert!(catalog.contains(message), "{message}");
    }
}

#[test]
fn a_failed_fetch_warns_every_worktree_tracking_that_remote() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    init_git_repo(&repo);
    let git = |args: &[&str]| {
        let run = Command::new("git").args(args).current_dir(&repo).output();
        assert!(run.expect("run git").status.success(), "git {args:?}");
    };
    let linked = tmp.path().join("linked");
    git(&["worktree", "add", "-b", "topic", &linked.to_string_lossy()]);
    let missing = tmp.path().join("missing").to_string_lossy().into_owned();
    git(&["remote", "add", "origin", &missing]);
    let (svc, _) = make_service(tmp.path());
    let location = |path: &Path| ProjectLocation::deserialize(posix_loc(path)).unwrap();
    let warned = |path: &Path, tracking: &str| {
        let mut status = non_repo_status();
        status.is_repo = true;
        status.tracking = tracking.to_owned();
        svc.attach_fetch_problem(&location(path), &mut status);
        status.remote_fetch_problem.map(|problem| problem.remote)
    };

    svc.handle_git_fetch(&json!({ "projectLocation": posix_loc(&repo) }))
        .expect_err("the remote does not exist");

    assert_eq!(warned(&linked, "origin/main").as_deref(), Some("origin"));
    assert_eq!(warned(&linked, "").as_deref(), Some("origin"));
    // Another remote's failure says nothing about this branch.
    assert_eq!(warned(&linked, "upstream/main"), None);
    svc.record_fetch_problem(
        &location(&repo),
        "upstream",
        "git_admission_wait_timeout: busy",
    );
    assert_eq!(warned(&repo, "upstream/main"), None);
    svc.clear_fetch_problem(&location(&linked), "origin");
    assert_eq!(warned(&repo, "origin/main"), None);
    svc.clean_shutdown();
}

#[test]
fn a_frozen_source_rollback_that_fails_names_what_it_left_behind() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    init_git_repo(&repo);
    // The new checkout's hook makes the metadata unwritable and locks the
    // worktree, so neither it nor its branch can be taken away again.
    let hook = repo.join(".git/hooks/post-checkout");
    fs::write(
        &hook,
        "#!/bin/sh\ngit worktree lock \"$(git rev-parse --show-toplevel)\"\n\
         : > \"$(git rev-parse --git-common-dir)/config.lock\"\n",
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    }
    let (svc, _) = make_service(&tmp.path().join("data"));
    let path = tmp.path().join("frozen");
    let error = svc
        .dispatch(
            "gitAddWorktree",
            &json!({
                "projectLocation": posix_loc(&repo),
                "path": path.to_string_lossy(),
                "branch": "frozen",
                "createBranch": true,
                "sourceBranch": "main",
                "startPoint": rev_parse(&repo, "main"),
            }),
        )
        .unwrap_err();
    assert!(
        error.starts_with("Failed to record frozen source metadata: "),
        "{error}"
    );
    assert!(error.contains(". Rollback left worktree at "), "{error}");
    assert!(error.contains("; branch frozen: "), "{error}");
    assert!(path.is_dir());
    svc.clean_shutdown();
}

fn rev_parse(dir: &Path, rev: &str) -> String {
    let out = Command::new("git")
        .args(["rev-parse", rev])
        .current_dir(dir)
        .output()
        .expect("git command failed to spawn");
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

#[test]
fn a_failed_git_command_speaks_the_message_catalog() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    init_git_repo(&repo);
    let location: ProjectLocation = serde_json::from_value(posix_loc(&repo)).unwrap();

    let error = exec_git(&location, &["rev-parse", "--verify", "no-such-ref"]).unwrap_err();

    assert!(error.starts_with("Git rev-parse failed: fatal:"), "{error}");
    let catalog = include_str!("../../../../../src/shared/messages.ts");
    assert!(catalog.contains("Git {command} failed: {detail}"));
}

#[test]
fn a_refused_file_action_says_why_without_naming_a_host_path() {
    use crate::http_v3::{V3Response, public_errors::withhold_internal_detail};

    let dir = tempfile::tempdir().expect("tempdir");
    let project = dir.path().join("project");
    fs::create_dir_all(project.join("taken")).expect("folder");
    fs::write(project.join("note.txt"), "note").expect("note");
    let svc = GitWorkspaceService::new(dir.path().join("data"), Arc::new(EventBus::new()), |_| {
        Ok(())
    });
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    let location = json!({"kind": kind, "path": project.to_string_lossy()});
    let shown = |detail: &str| {
        withhold_internal_detail(
            "test",
            V3Response::error(502, "supervisor_bridge_error", detail),
        )
    };
    let refusal = |method: &str, mut payload: Value| {
        payload["projectLocation"] = location.clone();
        let error = svc.dispatch(method, &payload).expect_err(method);
        let response = shown(&error);
        assert_eq!(response.status, 502);
        response.error_message().expect("message")
    };

    let exists = "An entry already exists at note.txt.";
    let create =
        |path: &str, kind: &str| refusal("createProjectEntry", json!({"path": path, "type": kind}));
    assert_eq!(create("note.txt", "file"), exists);
    assert_eq!(create("note.txt", "directory"), exists);
    assert_eq!(
        create("taken", "directory"),
        "An entry already exists at taken."
    );

    let rename = |path: &str, next: &str| {
        refusal(
            "renameProjectEntry",
            json!({"path": path, "nextName": next}),
        )
    };
    assert_eq!(rename("taken", "note.txt"), exists);
    assert_eq!(
        rename("note.txt", "a/b"),
        "Name cannot contain path separators."
    );
    assert_eq!(rename("note.txt", " "), "Name cannot be empty.");
    assert_eq!(rename("note.txt", ".."), "Invalid name.");

    let gone = "ENOENT: No such file or directory: taken/gone.txt";
    assert_eq!(rename("taken/gone.txt", "other.txt"), gone);
    for (method, mut payload) in [
        ("readProjectFile", json!({})),
        (
            "writeProjectFile",
            json!({"content": "x", "baseModifiedAtMs": 1.0}),
        ),
        ("deleteProjectEntry", json!({})),
        ("moveProjectEntry", json!({"nextParentPath": ""})),
    ] {
        payload["path"] = json!("taken/gone.txt");
        assert_eq!(refusal(method, payload), gone, "{method}");
    }
    assert_eq!(
        refusal(
            "listProjectTree",
            json!({"directoryPath": "taken/gone.txt"})
        ),
        gone
    );
    assert_eq!(
        refusal("readProjectFile", json!({"path": "../outside"})),
        "Path traversal is not allowed."
    );

    for sentence in [
        "Symbolic links are not allowed for project mutations.",
        "Path escapes the project root.",
    ] {
        assert_eq!(shown(sentence).error_message().as_deref(), Some(sentence));
    }
    let outside = dir.path().join("secret").to_string_lossy().into_owned();
    for hidden in [
        format!("Failed to create file a: {outside} is locked"),
        format!("An entry already exists at {outside}."),
        format!("ENOENT: No such file or directory: {outside}"),
        "ENOENT: No such file or directory: ../secret".to_owned(),
        "An entry already exists at /home/secret.".to_owned(),
        "Path escapes the project root. /home/secret".to_owned(),
    ] {
        assert_eq!(
            shown(&hidden).error_message().as_deref(),
            Some("The supervisor request failed."),
            "{hidden}"
        );
    }
}

#[test]
fn git_add_worktree_prunes_stale_registration_and_retries() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);
    let (svc, _events) = make_service(dir.path());
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    let loc = json!({ "kind": kind, "path": repo.to_string_lossy() });

    // Create a worktree on a new branch, then delete its directory on disk
    // without unregistering it in Git (simulating a deferred Windows removal or
    // external folder deletion).
    let stale_path = dir.path().join("wt-stale");
    svc.dispatch(
        "gitAddWorktree",
        &json!({
            "projectLocation": loc,
            "path": stale_path.to_string_lossy(),
            "branch": "feature/reused",
            "createBranch": true,
        }),
    )
    .expect("initial worktree add");
    fs::remove_dir_all(&stale_path).expect("delete stale worktree directory");

    // Re-adding a worktree on the same branch (or at the same stale path)
    // automatically prunes the stale registration and succeeds.
    let retry_path = dir.path().join("wt-fresh");
    let retried = svc
        .dispatch(
            "gitAddWorktree",
            &json!({
                "projectLocation": loc,
                "path": retry_path.to_string_lossy(),
                "branch": "feature/reused",
                "createBranch": false,
            }),
        )
        .expect("stale registration should be pruned and retried");
    assert_eq!(retried["path"], json!(retry_path.to_string_lossy()));
    assert!(retry_path.join(".git").is_file());

    // A live worktree on disk is NOT pruned and still refuses a duplicate checkout.
    let duplicate_path = dir.path().join("wt-dup");
    let err = svc
        .dispatch(
            "gitAddWorktree",
            &json!({
                "projectLocation": loc,
                "path": duplicate_path.to_string_lossy(),
                "branch": "feature/reused",
                "createBranch": false,
            }),
        )
        .expect_err("live worktree must remain protected");
    assert!(
        err.to_ascii_lowercase().contains("already")
            && err.to_ascii_lowercase().contains("feature/reused"),
        "{err}"
    );
    svc.clean_shutdown();
}

#[test]
fn resolve_home_from_env_handles_windows_and_posix_fallbacks() {
    use std::ffi::OsString;
    let map = |pairs: &[(&str, &str)]| {
        let owned: Vec<(String, OsString)> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), OsString::from(v)))
            .collect();
        move |key: &str| owned.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone())
    };

    assert_eq!(
        location::resolve_home_from_env(
            true,
            map(&[("USERPROFILE", r"C:\Users\alice"), ("HOME", "/home/alice")]),
        ),
        Some(PathBuf::from(r"C:\Users\alice"))
    );
    assert_eq!(
        location::resolve_home_from_env(
            true,
            map(&[
                ("USERPROFILE", ""),
                ("HOMEDRIVE", "C:"),
                ("HOMEPATH", r"\Users\bob"),
            ]),
        ),
        Some(PathBuf::from(r"C:\Users\bob"))
    );
    assert_eq!(
        location::resolve_home_from_env(
            true,
            map(&[("HOMEDRIVE", "C:"), ("HOMEPATH", ""), ("HOME", r"D:\home")]),
        ),
        Some(PathBuf::from(r"D:\home"))
    );
    assert_eq!(
        location::resolve_home_from_env(
            false,
            map(&[("USERPROFILE", r"C:\Users\alice"), ("HOME", "/home/alice")]),
        ),
        Some(PathBuf::from("/home/alice"))
    );
    assert_eq!(
        location::resolve_home_from_env(false, map(&[("HOME", "")])),
        None
    );
}
