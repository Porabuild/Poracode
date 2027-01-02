#![allow(clippy::unwrap_used)]

use std::path::PathBuf;

use super::super::checkpoint_set::CheckpointSet;
use super::super::checkpoint_set::tests::{commit_all, output, read, repository, write};
use super::super::tests::{folder, git as run_git, seed_project};
use super::*;

const PROJECT: &str = "acme-workspace";

struct Host {
    db: Arc<EmbeddedDb>,
    repositories: Arc<Repositories>,
    git: Arc<GitWorkspaceService>,
    set: WorktreeSet,
    // Dropped last: Windows cannot delete a folder with open files in it.
    dir: tempfile::TempDir,
}

impl Host {
    /// A project folder with these repositories in it; "" is the root.
    fn new(repositories: &[&str]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(PROJECT)).unwrap();
        for path in repositories {
            repository(&dir.path().join(PROJECT).join(path));
        }
        Self::open(dir)
    }

    /// Submodules `api`, and `web-app` whose name differs from its path.
    fn superproject() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join(PROJECT);
        repository(&project);
        let web_name = if cfg!(windows) {
            "the 'web' app"
        } else {
            "the \"web\" app"
        };
        for (name, path) in [("api", "api"), (web_name, "libs/web-app")] {
            let source = dir.path().join("remotes").join(path);
            repository(&source);
            let mut args = vec!["-c", "protocol.file.allow=always", "submodule", "add"];
            args.extend(["--quiet", "--name", name, source.to_str().unwrap(), path]);
            run_git(&project, &args);
        }
        commit_all(&project);
        Self::open(dir)
    }

    fn open(dir: tempfile::TempDir) -> Self {
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
        seed_project(&db, "p", &dir.path().join(PROJECT));
        let (repositories, git, set) = Self::start(&db, dir.path());
        Self {
            dir,
            db,
            repositories,
            git,
            set,
        }
    }

    fn start(
        db: &Arc<EmbeddedDb>,
        data: &Path,
    ) -> (Arc<Repositories>, Arc<GitWorkspaceService>, WorktreeSet) {
        let events = Arc::new(EventBus::new());
        let git = GitWorkspaceService::new(data.join("data"), Arc::clone(&events), |_| Ok(()));
        let git = Arc::new(git);
        let repositories = Arc::new(Repositories::new(Arc::clone(db), Arc::clone(&events)));
        git.use_repositories(Arc::clone(&repositories));
        let set = WorktreeSet::new(
            Arc::clone(db),
            Arc::clone(&repositories),
            Arc::clone(&git),
            None,
            events,
        );
        (repositories, git, set)
    }

    fn restart(&self) {
        let (_, _, set) = Self::start(&self.db, self.dir.path());
        set.recover();
    }

    fn at(&self, path: &str) -> PathBuf {
        self.dir.path().join(PROJECT).join(path)
    }

    fn run(&self, method: &str, mut payload: Value) -> Outcome<Value> {
        if payload["projectId"].is_null() {
            payload["projectId"] = json!("p");
        }
        self.set.run(method, &payload).unwrap()
    }

    fn create_with(&self, ids: &[&str], extra: Value) -> Outcome<Value> {
        let mut payload = json!({ "branch": "fix", "operationKey": "one",
            "selections": select(ids) });
        for (key, value) in extra.as_object().unwrap() {
            payload[key] = value.clone();
        }
        self.run("createRepositoryWorktree", payload)
    }

    fn create(&self, ids: &[&str]) -> PathBuf {
        let created = self.create_with(ids, json!({})).unwrap();
        PathBuf::from(created["worktreePath"].as_str().unwrap())
    }

    fn add_folder(&self, name: &str) -> String {
        let path = self.dir.path().join(name);
        if !path.exists() {
            repository(&path);
        }
        let listed = self
            .repositories
            .run(
                "addProjectRepository",
                &json!({ "projectId": "p", "path": path }),
            )
            .unwrap()
            .unwrap();
        let last = listed["repositories"].as_array().unwrap().last().unwrap();
        last["id"].as_str().unwrap().to_owned()
    }

    fn list(&self, folder: &Path) -> Value {
        self.run(
            "listWorktreeRepositories",
            json!({ "worktreePath": folder }),
        )
        .unwrap()
    }

    fn inspect(&self, folder: &Path) -> Outcome<Vec<(String, u64, u64)>> {
        let listed = self.run("inspectWorktreeRemoval", json!({ "worktreePath": folder }))?;
        Ok(listed
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| {
                (
                    entry["repositoryId"].as_str().unwrap().to_owned(),
                    entry["uncommitted"].as_u64().unwrap(),
                    entry["unpushed"].as_u64().unwrap(),
                )
            })
            .collect())
    }

    /// Without `confirmed`, the request of a client that knows nothing of it.
    /// With it, the user agrees to what the folder holds right now.
    fn remove(&self, path: &Path, confirmed: bool) -> Outcome<Value> {
        let seen = confirmed.then(|| self.seen(path));
        self.remove_after(path, seen)
    }

    fn seen(&self, folder: &Path) -> Value {
        self.run("inspectWorktreeRemoval", json!({ "worktreePath": folder }))
            .unwrap()
    }

    fn remove_after(&self, path: &Path, seen: Option<Value>) -> Outcome<Value> {
        let mut request = json!({ "projectLocation": folder(&self.at("")), "path": path,
            "force": true, "deleteBranch": true });
        if let Some(seen) = seen {
            request["confirmedRepositoryWork"] = seen;
        }
        self.set.remove_requested(&request).unwrap()
    }

    fn rows(&self) -> Vec<Row> {
        self.db.worktree_repositories(None, None).unwrap()
    }

    fn stop_at(&self, step: Option<(&str, bool)>) {
        *lock(&self.set.fault) = step.map(|(step, crash)| (step.to_owned(), crash));
    }

    /// Nothing is left of any thread folder.
    fn assert_clean(&self, repositories: &[PathBuf]) {
        assert!(self.rows().is_empty(), "{:?}", self.rows());
        for repository in repositories {
            let branches = output(repository, &["branch", "--format=%(refname:short)"]);
            assert_eq!(branches.trim(), "main", "{repository:?}");
            let trees = output(repository, &["worktree", "list", "--porcelain"]);
            assert_eq!(trees.matches("worktree ").count(), 1, "{trees}");
            let config = output(repository, &["config", "--list", "--local"]);
            assert!(!config.contains("branch.fix"), "{config}");
        }
        let root = self.dir.path().join("data/worktrees");
        for project in std::fs::read_dir(root).into_iter().flatten().flatten() {
            let left: Vec<_> = std::fs::read_dir(project.path()).unwrap().collect();
            assert!(left.is_empty(), "{left:?}");
        }
    }
}

fn select(ids: &[&str]) -> Value {
    ids.iter()
        .map(|id| json!({ "repositoryId": id, "baseBranch": "main" }))
        .collect()
}

fn branch_of(folder: &Path) -> String {
    output(folder, &["branch", "--show-current"])
        .trim()
        .to_owned()
}

fn status(folder: &Path) -> String {
    output(folder, &["status", "--porcelain"])
}

#[test]
fn a_superproject_thread_gets_the_root_and_the_selected_submodules() {
    let host = Host::superproject();
    let fix = host.create(&["api"]);
    assert_eq!(branch_of(&fix), "fix");
    assert_eq!(branch_of(&fix.join("api")), "fix");
    assert_eq!(status(&fix), "");
    assert!(is_free_folder(&fix.join("libs/web-app")));
    let listed = host.list(&fix);
    assert_eq!(listed.as_array().unwrap().len(), 2);
    assert_eq!(listed[1]["repositoryId"], "api");
    assert_eq!(listed[1]["currentBranch"], "fix");
    assert_eq!(listed[1]["baseRef"], "main");
    assert_eq!(listed[1]["state"], "ready");
    assert_eq!(status(&host.at("")), "", "the main checkout is untouched");
    let chosen = || {
        let choices = host.db.project_repository_choices("p").unwrap();
        choices.last_selection.unwrap()
    };
    assert_eq!(chosen(), ["api"]);

    host.remove(&fix, false).unwrap();
    assert!(!fix.exists());
    let alone = host
        .create_with(&[""], json!({ "operationKey": "alone" }))
        .unwrap();
    assert_eq!(chosen(), [""], "the root alone is a choice too");
    host.remove(Path::new(alone["worktreePath"].as_str().unwrap()), false)
        .unwrap();
    host.assert_clean(&[host.at(""), host.at("api"), host.at("libs/web-app")]);
}

#[test]
fn a_folder_thread_gets_loose_files_and_the_selected_repositories() {
    let host = Host::new(&["api", "apps/web-app"]);
    write(host.at("README.md"), "shared");
    write(
        host.at("big"),
        &"x".repeat(loose::MAX_LOOSE_FILE as usize + 1),
    );
    write(host.at("docs/guide.md"), "not a loose file");
    let fix = host.create(&["api", "apps/web-app"]);
    assert_eq!(branch_of(&fix.join("apps/web-app")), "fix");
    assert_eq!(read(fix.join("README.md")), "shared");
    assert!(!fix.join("big").exists() && !fix.join("docs").exists());
    assert!(!fix.starts_with(host.at("")));

    write(fix.join("README.md"), "edited");
    write(fix.join("notes/plan.md"), "the user's own");
    let listed = host.inspect(&fix).unwrap();
    assert_eq!(listed[0], (String::new(), 2, 0), "{listed:?}");
    let refused = host.remove(&fix, false).unwrap_err();
    assert_eq!(refused.code, "repository_work_at_risk");
    // The user agreed. A file nobody copied still survives.
    host.remove(&fix, true).unwrap();
    assert_eq!(read(fix.join("notes/plan.md")), "the user's own");
    assert!(!fix.join("README.md").exists() && !fix.join("api").exists());
    assert!(!fix.join("apps").exists());
    std::fs::remove_dir_all(&fix).unwrap();
    host.assert_clean(&[host.at("api"), host.at("apps/web-app")]);
}

#[test]
fn separate_and_added_repositories_get_folders_with_distinct_names() {
    let host = Host::new(&[]);
    let first = host.add_folder("one/api");
    let second = host.add_folder("two/api");
    let fix = host.create(&[&first, &second]);
    let mut names = folder_names(&json_place(&fix)).unwrap();
    names.sort();
    assert_eq!(names, ["api", "api-2"]);

    // Next to a superproject, whose own `api` folder is taken.
    let other = Host::superproject();
    let added = other.add_folder("one/api");
    let fix = other.create(&["api", &added]);
    assert_eq!(branch_of(&fix.join("api-2")), "fix");
    other.remove(&fix, true).unwrap();
    other.assert_clean(&[
        other.at(""),
        other.at("api"),
        other.dir.path().join("one/api"),
    ]);
}

fn json_place(path: &Path) -> ProjectLocation {
    parse_location(&folder(path)).unwrap()
}

#[test]
fn the_folder_is_inside_the_project_only_around_its_submodules() {
    let host = Host::superproject();
    let added = host.add_folder("tools");
    let mut project = host
        .db
        .execute_op("read_project", &json!({ "id": "p" }))
        .unwrap();
    project["worktreeLocation"] = json!({ "mode": "project-relative" });
    host.db
        .execute_op(
            "upsert_project",
            &json!({ "project": project, "sortOrder": 0 }),
        )
        .unwrap();
    let inside = host.create(&["api"]);
    assert!(
        inside.starts_with(host.at(".poracode/worktrees")),
        "{inside:?}"
    );
    let outside = host
        .create_with(&["api", &added], json!({ "operationKey": "two" }))
        .unwrap();
    let outside = Path::new(outside["worktreePath"].as_str().unwrap());
    assert!(!outside.starts_with(host.at("")), "{outside:?}");
    // A folder inside the project cannot take a repository from outside.
    let refused = host
        .run(
            "addWorktreeRepositories",
            json!({ "worktreePath": inside, "selections": select(&[&added]),
                "operationKey": "three" }),
        )
        .unwrap_err();
    // A 5xx would tell clients that it may have been applied.
    assert_eq!(
        (refused.status, refused.code.as_ref()),
        (409, "repository_worktree_failed")
    );
}

#[test]
fn a_folder_that_lost_its_repository_is_not_taken_for_the_one_around_it() {
    let host = Host::superproject();
    let fix = host.create(&["api"]);
    let (git, away) = (host.at("libs/web-app/.git"), host.at("away"));
    std::fs::rename(&git, &away).unwrap();
    let ids = ["libs/web-app"];
    let created = host
        .create_with(&ids, json!({ "operationKey": "two" }))
        .unwrap_err();
    let added = host
        .run(
            "addWorktreeRepositories",
            json!({ "worktreePath": fix, "selections": select(&ids), "operationKey": "three" }),
        )
        .unwrap_err();
    for error in [created, added] {
        assert_eq!(error.code, "repository_not_ready", "{error:?}");
    }
    std::fs::rename(&away, &git).unwrap();
}

#[test]
fn submodule_commands_leave_the_thread_and_the_main_checkout_alone() {
    let host = Host::superproject();
    let fix = host.create(&["api", "libs/web-app"]);
    for name in ["api", "libs/web-app"] {
        write(fix.join(name).join("committed"), "work");
        commit_all(&fix.join(name));
        write(fix.join(name).join("file"), "edited");
    }
    let state = |folder: &Path| {
        ["api", "libs/web-app"].map(|name| {
            let folder = folder.join(name);
            (
                branch_of(&folder),
                output(&folder, &["rev-parse", "HEAD"]),
                status(&folder),
            )
        })
    };
    let before = (state(&fix), state(&host.at("")), status(&host.at("")));
    let allow = ["-c", "protocol.file.allow=always"];
    for args in [
        &["submodule", "update"][..],
        &["submodule", "update", "--init"],
        &["submodule", "update", "--init", "--recursive"],
        &["submodule", "update", "--init", "--force"],
        &["submodule", "update", "--init", "--force", "--checkout"],
        &["submodule", "update", "--init", "--checkout", "--recursive"],
        &["submodule", "update", "--remote"],
        &["submodule", "update", "--init", "--remote", "--force"],
        &["submodule", "update", "--checkout", "--force", "api"],
        &[
            "submodule",
            "update",
            "--init",
            "--checkout",
            "--force",
            "libs/web-app",
        ],
        &["submodule", "sync"],
        &["submodule", "sync", "--recursive"],
        &["submodule", "foreach", "git status"],
        &["checkout", "--recurse-submodules", "fix"],
        &["checkout", "--recurse-submodules", "--force", "fix"],
        &["reset", "--hard"],
        &["clean", "-ffdx"],
    ] {
        // Some forms are refused. Either way nothing may move.
        let _ = std::process::Command::new("git")
            .args(allow)
            .args(args)
            .current_dir(&fix)
            .output()
            .unwrap();
        let after = (state(&fix), state(&host.at("")), status(&host.at("")));
        assert_eq!(after, before, "{args:?}");
    }
    // The main checkout itself still works with submodules.
    run_git(
        &host.at(""),
        &[&allow[..], &["submodule", "update", "--init"]].concat(),
    );
    assert_eq!(state(&host.at("")), before.1);
}

#[test]
fn shared_settings_that_worktrees_cannot_share_move_to_the_main_checkout() {
    let host = Host::superproject();
    let root = host.at("");
    run_git(&root, &["config", "core.worktree", root.to_str().unwrap()]);
    let fix = host.create(&["api"]);
    let shared = output(&root, &["config", "--file", ".git/config", "--list"]);
    assert!(!shared.contains("core.worktree"), "{shared}");
    let own = output(&root, &["config", "--worktree", "--get", "core.worktree"]);
    assert_eq!(own.trim(), root.to_str().unwrap());
    assert_eq!(status(&root), "");
    assert_eq!(status(&fix), "");
}

#[test]
fn a_taken_branch_name_is_avoided_everywhere() {
    let host = Host::new(&["api", "web-app"]);
    run_git(&host.at("web-app"), &["branch", "fix"]);
    run_git(&host.at("api"), &["branch", "fix-2/nested"]);
    let created = host.create_with(&["api", "web-app"], json!({})).unwrap();
    assert_eq!(created["branch"], "fix-3");
    assert_eq!(output(&host.at("api"), &["branch", "--list", "fix"]), "");
}

#[test]
fn a_bad_request_changes_nothing() {
    let host = Host::new(&["api", "web-app"]);
    let code = |ids: &[&str], extra: Value| host.create_with(ids, extra).unwrap_err();
    assert_eq!(code(&["api", "api"], json!({})).code, "invalid_repository");
    assert_eq!(code(&["nope"], json!({})).code, "repository_not_found");
    let missing = code(
        &[],
        json!({ "selections": [{ "repositoryId": "api", "baseBranch": "main" },
            { "repositoryId": "web-app", "baseBranch": "gone" }] }),
    );
    assert_eq!(missing.code, "repository_branch_missing");
    assert!(missing.message.contains("web-app"), "{missing:?}");
    assert_eq!(
        code(&["api"], json!({ "branch": "-x" })).code,
        "invalid_repository"
    );
    host.assert_clean(&[host.at("api"), host.at("web-app")]);
}

#[test]
fn branches_that_cannot_be_read_are_not_called_missing() {
    let host = Host::new(&["api"]);
    let api = host.at("api");
    run_git(&api, &["pack-refs", "--all"]);
    let packed = api.join(".git/packed-refs");
    let refs = std::fs::read(&packed).unwrap();
    std::fs::write(&packed, "not a list of branches\n").unwrap();
    let failed = host.create_with(&["api"], json!({})).unwrap_err();
    assert_ne!(failed.code, "repository_branch_missing", "{failed:?}");
    std::fs::write(&packed, refs).unwrap();
    host.create(&["api"]);
}

const STEPS: [&str; 8] = [
    "rows",
    "guard",
    "repository:",
    "repository:api",
    "copy",
    "transfer",
    "loose",
    "ready",
];

#[test]
fn a_failure_at_any_step_leaves_no_trace() {
    for step in STEPS {
        let host = Host::superproject();
        host.stop_at(Some((step, false)));
        let error = host
            .create_with(&["api", "libs/web-app"], json!({}))
            .unwrap_err();
        assert_eq!(error.code, "repository_worktree_failed", "{error:?}");
        assert!(!error.message.contains("Not everything"), "{error:?}");
        host.assert_clean(&[host.at(""), host.at("api"), host.at("libs/web-app")]);
        host.stop_at(None);
        // The same key can be used again.
        host.create(&["api", "libs/web-app"]);
    }
}

#[test]
fn a_failure_in_a_plain_folder_leaves_no_trace_and_no_change() {
    for step in [
        "rows",
        "repository:web-app",
        "copy",
        "transfer",
        "loose",
        "ready",
    ] {
        let host = Host::new(&["api", "web-app"]);
        write(host.at("README.md"), "shared");
        write(host.at("api/file"), "edited");
        host.stop_at(Some((step, false)));
        host.create_with(&["api", "web-app"], json!({ "transferUncommitted": true }))
            .unwrap_err();
        assert_eq!(status(&host.at("api")), " M file\n", "{step}");
        host.assert_clean(&[host.at("api"), host.at("web-app")]);
    }
}

#[test]
fn a_stopped_creation_is_taken_back_at_startup() {
    for step in STEPS {
        let host = Host::superproject();
        write(host.at("api/file"), "edited");
        write(host.at("api/new"), "untracked");
        host.stop_at(Some((step, true)));
        host.create_with(&["api"], json!({ "transferUncommitted": true }))
            .unwrap_err();
        assert!(!host.rows().is_empty());
        host.restart();
        host.assert_clean(&[host.at(""), host.at("api")]);
        assert_eq!(read(host.at("api/file")), "edited");
    }
}

#[test]
fn a_stopped_creation_with_new_work_stays_visible() {
    let host = Host::new(&["api"]);
    write(host.at("README.md"), "shared");
    host.stop_at(Some(("ready", true)));
    host.create_with(&["api"], json!({})).unwrap_err();
    let folder = PathBuf::from(&host.rows()[0].worktree_path);
    write(folder.join("api/new"), "somebody's work");
    host.restart();
    assert_eq!(read(folder.join("api/new")), "somebody's work");
    assert_eq!(host.list(&folder)[0]["state"], "creating");
    host.stop_at(None);
    let again = host.create_with(&["api"], json!({})).unwrap_err();
    assert_eq!(again.code, "repository_worktree_failed");
}

#[test]
fn a_stopped_removal_is_finished_at_startup() {
    let host = Host::new(&["api", "web-app"]);
    write(host.at("README.md"), "shared");
    let fix = host.create(&["api", "web-app"]);
    host.set.set_state(&host.rows(), REMOVING).unwrap();
    // One checkout was already gone.
    run_git(
        &host.at("api"),
        &["worktree", "remove", fix.join("api").to_str().unwrap()],
    );
    host.restart();
    assert!(!fix.exists());
    assert!(host.rows().is_empty());

    let fix = host
        .create_with(&["api", "web-app"], json!({ "branch": "other" }))
        .unwrap();
    let fix = PathBuf::from(fix["worktreePath"].as_str().unwrap());
    write(fix.join("web-app/new"), "work");
    host.set.set_state(&host.rows(), REMOVING).unwrap();
    host.restart();
    assert!(fix.join("api").exists());
    assert_eq!(
        host.list(&fix)[1]["state"],
        "ready",
        "shown to the user again"
    );
}

#[test]
fn a_repeated_request_returns_the_same_folder() {
    let host = Host::superproject();
    let first = host.create_with(&["api"], json!({})).unwrap();
    assert_eq!(host.create_with(&["api"], json!({})).unwrap(), first);
    let other = host.create_with(&["libs/web-app"], json!({})).unwrap_err();
    assert_eq!(other.code, "repository_operation_conflict");
    // Another thread of the project has its own folder and branch.
    let second = host
        .create_with(&["api"], json!({ "operationKey": "two" }))
        .unwrap();
    assert_eq!(second["branch"], "fix-2");
    assert_eq!(host.rows().len(), 4);
}

#[test]
fn requests_at_the_same_time_do_not_mix() {
    let host = Host::new(&["api", "web-app"]);
    let results: Vec<Value> = std::thread::scope(|scope| {
        let handles: Vec<_> = ["one", "one", "two", "three"]
            .map(|key| {
                let host = &host;
                scope.spawn(move || {
                    host.create_with(&["api", "web-app"], json!({ "operationKey": key }))
                        .unwrap()
                })
            })
            .into_iter()
            .collect();
        handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect()
    });
    assert_eq!(results[0], results[1]);
    let folders: HashSet<&str> = results
        .iter()
        .map(|result| result["worktreePath"].as_str().unwrap())
        .collect();
    assert_eq!(folders.len(), 3);
}

#[test]
fn an_addition_waits_for_a_creation_with_the_same_key() {
    let host = Host::superproject();
    let by_hand = host.dir.path().join("by-hand");
    run_git(
        &host.at(""),
        &[
            "worktree",
            "add",
            "--quiet",
            "-b",
            "mine",
            by_hand.to_str().unwrap(),
        ],
    );
    let (created, added) = std::thread::scope(|scope| {
        let create = scope.spawn(|| host.create_with(&["api"], json!({})));
        while host.rows().is_empty() {
            std::thread::yield_now();
        }
        let payload = json!({ "worktreePath": by_hand, "operationKey": "one",
            "selections": select(&["api"]) });
        let added = host.run("addWorktreeRepositories", payload);
        (create.join().unwrap(), added)
    });
    // The running creation was not taken for one that a stopped host left.
    let fix = PathBuf::from(created.unwrap()["worktreePath"].as_str().unwrap());
    assert_eq!(read(fix.join("api/file")), "committed");
    assert_eq!(added.unwrap_err().code, "repository_operation_conflict");
}

#[test]
fn uncommitted_changes_move_with_every_repository() {
    let host = Host::superproject();
    for name in ["", "api"] {
        write(host.at(name).join("file"), "edited");
        write(host.at(name).join("staged"), "staged");
        run_git(&host.at(name), &["add", "staged"]);
        write(host.at(name).join("new"), "untracked");
    }
    write(host.at("libs/web-app/file"), "not selected");
    let before = ["", "api"].map(|name| status(&host.at(name)));
    let kept = host
        .create_with(
            &["api"],
            json!({ "transferUncommitted": true, "keepChangesInSource": true }),
        )
        .unwrap();
    let kept = PathBuf::from(kept["worktreePath"].as_str().unwrap());
    assert_eq!(["", "api"].map(|name| status(&host.at(name))), before);
    assert_eq!(status(&kept.join("api")), before[1]);
    assert_eq!(status(&kept), before[0].replace(" M libs/web-app\n", ""));

    let moved = host
        .create_with(
            &["api"],
            json!({ "transferUncommitted": true, "operationKey": "two" }),
        )
        .unwrap();
    let moved = PathBuf::from(moved["worktreePath"].as_str().unwrap());
    assert_eq!(status(&moved.join("api")), before[1]);
    assert_eq!(status(&host.at("api")), "");
    assert_eq!(read(host.at("libs/web-app/file")), "not selected");
    assert!(output(&host.at("api"), &["stash", "list"]).is_empty());
    assert!(output(&host.at("api"), &["for-each-ref", "refs/poracode"]).is_empty());
}

#[test]
fn an_untracked_file_that_the_base_tracks_stays_tracked() {
    let host = Host::new(&["api"]);
    let api = host.at("api");
    run_git(&api, &["switch", "--quiet", "-c", "newer"]);
    write(api.join("same [1]"), "text");
    commit_all(&api);
    run_git(&api, &["switch", "--quiet", "main"]);
    write(api.join("same [1]"), "text");
    write(api.join("new"), "untracked");
    let moved = host
        .create_with(
            &[],
            json!({ "transferUncommitted": true, "selections": [
                { "repositoryId": "api", "baseBranch": "newer" }] }),
        )
        .unwrap();
    let moved = PathBuf::from(moved["worktreePath"].as_str().unwrap());
    assert_eq!(status(&moved.join("api")), "?? new\n");
}

#[test]
fn a_file_taken_out_of_the_index_moves_that_way() {
    let host = Host::new(&["api"]);
    let api = host.at("api");
    run_git(&api, &["branch", "older"]);
    write(api.join("later"), "text");
    commit_all(&api);
    for base in ["main", "older"] {
        run_git(&api, &["rm", "--quiet", "--cached", "file"]);
        write(api.join("new"), "untracked");
        let moved = host
            .create_with(
                &[],
                json!({ "transferUncommitted": true, "operationKey": base, "selections": [
                    { "repositoryId": "api", "baseBranch": base }] }),
            )
            .unwrap();
        let moved = PathBuf::from(moved["worktreePath"].as_str().unwrap()).join("api");
        assert_eq!(status(&moved), "D  file\n?? file\n?? new\n", "{base}");
        assert_eq!(status(&api), "");
    }
}

#[test]
fn changes_that_do_not_fit_the_base_stop_everything() {
    let host = Host::new(&["api", "web-app"]);
    run_git(&host.at("web-app"), &["branch", "old"]);
    write(host.at("web-app/file"), "moved on");
    commit_all(&host.at("web-app"));
    write(host.at("web-app/file"), "edited");
    write(host.at("api/file"), "edited");
    let error = host
        .create_with(
            &[],
            json!({ "transferUncommitted": true, "selections": [
                { "repositoryId": "api", "baseBranch": "main" },
                { "repositoryId": "web-app", "baseBranch": "old" }] }),
        )
        .unwrap_err();
    assert!(error.message.starts_with("web-app: "), "{error:?}");
    assert_eq!(read(host.at("api/file")), "edited");
    assert_eq!(read(host.at("web-app/file")), "edited");
    assert!(host.rows().is_empty());
}

#[test]
fn ignored_files_are_copied_by_pattern() {
    let host = Host::new(&["api"]);
    write(host.at("api/.gitignore"), ".env*\n");
    commit_all(&host.at("api"));
    write(host.at("api/.env.local"), "PORT=1");
    let patch = json!({ "projectId": "p", "repositoryId": "api",
        "patch": { "copyPatterns": [".env*"] } });
    host.repositories
        .run("updateProjectRepository", &patch)
        .unwrap()
        .unwrap();
    let fix = host.create(&["api"]);
    assert_eq!(read(fix.join("api/.env.local")), "PORT=1");
}

#[test]
fn repositories_join_an_existing_thread() {
    let host = Host::superproject();
    let fix = host.create(&["api"]);
    let add = |id: &str, key: &str| {
        host.run(
            "addWorktreeRepositories",
            json!({ "worktreePath": fix, "selections": select(&[id]), "operationKey": key }),
        )
    };
    let listed = add("libs/web-app", "add").unwrap();
    assert_eq!(listed.as_array().unwrap().len(), 3);
    assert_eq!(add("libs/web-app", "add").unwrap(), listed);
    assert_eq!(branch_of(&fix.join("libs/web-app")), "fix");
    assert_eq!(status(&fix), "");
    assert_eq!(
        add("api", "again").unwrap_err().code,
        "repository_already_in_thread"
    );

    let tools = host.add_folder("tools");
    run_git(&host.dir.path().join("tools"), &["branch", "fix"]);
    let taken = add(&tools, "tools").unwrap_err();
    assert_eq!(taken.code, "repository_branch_taken");
    assert!(taken.message.starts_with("tools "), "{taken:?}");
    host.remove(&fix, false).unwrap();
    assert!(!fix.exists() && host.rows().is_empty());
}

#[test]
fn a_failed_addition_leaves_the_thread_as_it_was() {
    for (step, crash) in [
        ("rows", false),
        ("repository:libs/web-app", false),
        ("ready", true),
    ] {
        let host = Host::superproject();
        let fix = host.create(&["api"]);
        write(fix.join("api/new"), "work");
        let before = host.rows();
        host.stop_at(Some((step, crash)));
        let payload = json!({ "worktreePath": fix, "operationKey": "add",
            "selections": select(&["libs/web-app"]) });
        host.run("addWorktreeRepositories", payload).unwrap_err();
        host.restart();
        assert_eq!(host.rows(), before, "{step}");
        assert_eq!(read(fix.join("api/new")), "work");
        assert!(is_free_folder(&fix.join("libs/web-app")));
        // The empty folder of the submodule is back.
        assert_eq!(status(&fix), " M api\n");
    }
}

#[test]
fn an_ordinary_worktree_can_take_more_repositories() {
    let host = Host::superproject();
    let by_hand = host.dir.path().join("by-hand");
    let path = by_hand.to_str().unwrap();
    run_git(
        &host.at(""),
        &["worktree", "add", "--quiet", "-b", "mine", path],
    );
    let payload = json!({ "worktreePath": by_hand, "operationKey": "add",
        "selections": select(&["api"]) });
    host.run("addWorktreeRepositories", payload).unwrap();
    assert_eq!(branch_of(&by_hand.join("api")), "mine");
    let listed = host.list(&by_hand);
    assert_eq!(listed[0]["createdByUs"], false);
    assert!(own_settings(&by_hand).contains("submodule.api.update none"));
    // Only what Poracode added goes.
    host.remove(&by_hand, false).unwrap();
    assert_eq!(read(by_hand.join("file")), "committed");
    assert!(is_free_folder(&by_hand.join("api")));
    assert_eq!(status(&by_hand), "");
    assert_eq!(own_settings(&by_hand), "");
    let elsewhere = json!({ "worktreePath": host.dir.path(), "operationKey": "x",
        "selections": select(&["api"]) });
    let unknown = host.run("addWorktreeRepositories", elsewhere).unwrap_err();
    assert_eq!(unknown.code, "repository_worktree_not_found");
}

#[test]
fn removal_names_unsaved_and_unpushed_work() {
    let host = Host::superproject();
    let fix = host.create(&["api", "libs/web-app"]);
    write(fix.join("api/committed"), "work");
    commit_all(&fix.join("api"));
    write(fix.join("libs/web-app/new"), "work");
    assert_eq!(
        host.inspect(&fix).unwrap(),
        [
            (String::new(), 0, 0),
            ("api".to_owned(), 0, 1),
            ("libs/web-app".to_owned(), 1, 0)
        ]
    );
    let refused = host.remove(&fix, false).unwrap_err();
    assert_eq!(refused.code, "repository_work_at_risk");
    assert!(refused.message.contains("api") && refused.message.contains("web-app"));
    assert!(fix.join("libs/web-app/new").exists());
    assert!(host.rows().iter().all(|row| row.state == READY));

    // A checkout that cannot be read is not "nothing to lose".
    std::fs::write(fix.join("api/.git"), "gitdir: nowhere\n").unwrap();
    assert_eq!(
        host.inspect(&fix).unwrap_err().code,
        "repository_check_failed"
    );
    assert!(host.remove(&fix, false).is_err());
    let place = json_place(&host.at(""));
    let refused = host
        .set
        .check_removal(&place, fix.to_str().unwrap(), &ConfirmedWork::default());
    assert_eq!(refused.unwrap_err().code, "repository_check_failed");
}

/// Only a removal that covers all work goes through.
fn assert_refused(host: &Host, fix: &Path, seen: &Value) {
    let refused = host.remove_after(fix, Some(seen.clone())).unwrap_err();
    assert_eq!(
        (refused.status, refused.code.as_str()),
        (409, "repository_work_at_risk")
    );
    assert!(fix.join("api/file").exists());
    assert!(host.rows().iter().all(|row| row.state == READY));
}

#[test]
fn work_that_appears_after_the_confirmation_is_not_deleted() {
    let host = Host::superproject();
    let fix = host.create(&["api", "libs/web-app"]);
    write(fix.join("api/file"), "edited");
    let seen = host.seen(&fix);

    // A new file in a folder that was new already.
    write(fix.join("api/new/one"), "work");
    assert_refused(&host, &fix, &seen);
    std::fs::remove_dir_all(fix.join("api/new")).unwrap();

    // The edit is committed: fewer files, but one more commit.
    commit_all(&fix.join("api"));
    assert_refused(&host, &fix, &seen);

    // Work in a repository that the user did not see in the list.
    let mut listed = host.seen(&fix);
    listed.as_array_mut().unwrap().truncate(2);
    assert_eq!(listed[1]["repositoryId"], "api");
    write(fix.join("libs/web-app/new"), "work");
    assert_refused(&host, &fix, &listed);
    assert_refused(&host, &fix, &json!([]));

    // Ids of repositories that are not in the folder do not matter.
    let mut all = host.seen(&fix);
    let gone = json!({ "repositoryId": "gone", "uncommitted": 0, "unpushed": 9 });
    all.as_array_mut().unwrap().push(gone);
    host.remove_after(&fix, Some(all)).unwrap();
    assert!(!fix.exists());
    host.assert_clean(&[host.at(""), host.at("api"), host.at("libs/web-app")]);
}

#[test]
fn less_work_than_confirmed_is_deleted() {
    let host = Host::superproject();
    let fix = host.create(&["api"]);
    write(fix.join("api/file"), "edited");
    write(fix.join("api/new"), "work");
    let seen = host.seen(&fix);
    std::fs::remove_file(fix.join("api/new")).unwrap();
    host.remove_after(&fix, Some(seen)).unwrap();
    assert!(!fix.exists());
}

#[test]
fn changes_and_loose_files_of_the_root_count_together() {
    let host = Host::superproject();
    let fix = host.create(&["api"]);
    write(fix.join("file"), "edited");
    write(fix.join("notes.md"), "loose");
    let seen = host.seen(&fix);
    assert_eq!(host.inspect(&fix).unwrap()[0], (String::new(), 2, 0));
    write(fix.join("more.md"), "loose");
    assert_refused(&host, &fix, &seen);
    host.remove(&fix, true).unwrap();
    assert!(!fix.exists());

    // Without a repository at the root, the same id stands for loose files.
    let host = Host::new(&["api"]);
    write(host.at("README.md"), "shared");
    let fix = host.create(&["api"]);
    write(fix.join("README.md"), "edited");
    let seen = host.seen(&fix);
    write(fix.join("notes.md"), "loose");
    assert_refused(&host, &fix, &seen);
}

#[cfg(unix)]
#[test]
fn a_link_in_place_of_a_copied_file_is_a_change() {
    for (target, exists) in [("nowhere", false), ("api", true)] {
        let host = Host::new(&["api"]);
        write(host.at("README.md"), "shared");
        let fix = host.create(&["api"]);
        let target = host.at(target);
        std::fs::remove_file(fix.join("README.md")).unwrap();
        std::os::unix::fs::symlink(&target, fix.join("README.md")).unwrap();
        assert_eq!(
            host.remove(&fix, false).unwrap_err().code,
            "repository_work_at_risk"
        );
        host.remove(&fix, true).unwrap();
        assert!(!fix.exists());
        assert_eq!(target.exists(), exists);
    }
}

#[cfg(unix)]
#[test]
fn files_that_cannot_be_checked_stop_the_removal() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let host = Host::new(&["api"]);
    write(host.at("README.md"), "shared");
    let fix = host.create(&["api"]);
    let readme = fix.join("README.md");
    std::fs::set_permissions(&readme, std::fs::Permissions::from_mode(0o0)).unwrap();
    // Root can read everything, so there is nothing to refuse then.
    if std::fs::read(&readme).is_err() {
        assert_eq!(
            host.inspect(&fix).unwrap_err().code,
            "repository_check_failed"
        );
        assert!(host.remove(&fix, false).is_err());
    }
    std::fs::set_permissions(&readme, std::fs::Permissions::from_mode(0o644)).unwrap();

    // A link in place of the folder leads to files of the user.
    let moved = host.dir.path().join("moved");
    std::fs::rename(&fix, &moved).unwrap();
    symlink(host.at(""), &fix).unwrap();
    let refused = host.remove(&fix, false).unwrap_err();
    assert!(refused.message.contains("is a link now"), "{refused:?}");
    assert_eq!(read(host.at("README.md")), "shared");
    std::fs::remove_file(&fix).unwrap();
    std::fs::rename(&moved, &fix).unwrap();
    symlink(host.at("api"), fix.join("api-link")).unwrap();
    std::fs::rename(fix.join("api"), fix.join("old")).unwrap();
    std::fs::rename(fix.join("api-link"), fix.join("api")).unwrap();
    let refused = host.remove(&fix, false).unwrap_err();
    assert!(refused.message.contains("is a link now"), "{refused:?}");
    assert!(host.at("api/file").exists());
}

#[cfg(unix)]
#[test]
fn a_folder_reached_through_a_link_has_the_same_rows() {
    let host = Host::new(&["api"]);
    let fix = host.create(&["api"]);
    let link = host.dir.path().join("link");
    std::os::unix::fs::symlink(fix.parent().unwrap(), &link).unwrap();
    let other = link.join(fix.file_name().unwrap());
    let place = json_place(&host.at(""));
    let rows = thread_folder_rows(&host.db, "p", &place, other.to_str().unwrap()).unwrap();
    assert_eq!(rows, host.rows());
    assert!(
        thread_folder_rows(&host.db, "p", &place, "/elsewhere")
            .unwrap()
            .is_empty()
    );
}

#[test]
fn a_folder_of_another_system_with_the_same_path_is_not_taken_over() {
    let host = Host::superproject();
    let fix = host.root_worktree("fix", json!({}));
    let other = json!({ "worktreePath": fix, "repositoryId": "", "projectId": "other",
        "name": "other", "locationKind": "wsl", "locationDistro": "Ubuntu", "sourcePath": "/src",
        "checkoutPath": fix, "branch": "fix", "createdByUs": true, "state": "ready" });
    let row: Row = serde_json::from_value(other).unwrap();
    host.db
        .save_worktree_repositories(std::slice::from_ref(&row))
        .unwrap();
    let payload = json!({ "worktreePath": fix, "operationKey": "add",
        "selections": select(&["api"]) });
    let refused = host.run("addWorktreeRepositories", payload).unwrap_err();
    assert!(refused.message.contains("WSL"), "{refused:?}");
    assert_eq!(host.rows(), [row]);
}

#[test]
fn a_malformed_confirmation_is_refused() {
    let host = Host::superproject();
    let fix = host.create(&["api"]);
    let entry = json!({ "repositoryId": "api", "uncommitted": 1, "unpushed": 0 });
    let with = |key: &str, value: Value| {
        let mut entry = entry.clone();
        entry[key] = value;
        json!([entry])
    };
    let many = |count: usize| -> Value {
        (0..count)
            .map(|id| json!({ "repositoryId": id.to_string(), "uncommitted": 0, "unpushed": 0 }))
            .collect()
    };
    for bad in [
        json!(true),
        Value::Null,
        json!({}),
        json!(["api"]),
        json!([entry, entry]),
        with("repositoryId", Value::Null),
        with("repositoryId", json!("x".repeat(4097))),
        with("uncommitted", json!(-1)),
        with("uncommitted", json!(1.5)),
        with("unpushed", json!("1")),
        with("unpushed", Value::Null),
        many(501),
    ] {
        let refused = host.remove_after(&fix, Some(bad.clone())).unwrap_err();
        assert_eq!(
            (refused.status, refused.code.as_str()),
            (400, "invalid_request"),
            "{bad}"
        );
        assert!(fix.exists());
    }
    host.remove_after(&fix, Some(many(500))).unwrap();
    assert!(!fix.exists());
}

#[test]
fn an_unknown_repository_stops_even_a_forced_removal() {
    let host = Host::superproject();
    let fix = host.create(&["api"]);
    repository(&fix.join("tmp/clone"));
    let refused = host.remove(&fix, true).unwrap_err();
    assert!(refused.message.contains("tmp/clone"), "{refused:?}");
    assert!(fix.join("tmp/clone/file").exists() && fix.join("api/file").exists());
    // The thread keeps its repositories, now and after a restart.
    assert!(host.rows().iter().all(|row| row.state == READY));
    host.restart();
    assert!(fix.join("api/file").exists() && host.rows().len() == 2);
    std::fs::remove_dir_all(fix.join("tmp")).unwrap();
    // The user filled the folder of a submodule that is not in the thread.
    repository(&fix.join("libs/web-app"));
    assert!(host.remove(&fix, true).is_err());
    assert!(fix.join("libs/web-app/file").exists());
    std::fs::remove_dir_all(fix.join("libs/web-app")).unwrap();
    host.remove(&fix, true).unwrap();
    host.assert_clean(&[host.at(""), host.at("api")]);
}

#[test]
fn pruning_a_repository_of_its_own_project_keeps_thread_checkouts() {
    let host = Host::new(&["api"]);
    let fix = host.create(&["api"]);
    let root = host.dir.path().join("data/worktrees");
    let unused = root.join("unused");
    let path = unused.to_str().unwrap();
    run_git(
        &host.at("api"),
        &["worktree", "add", "--quiet", "-b", "unused", path],
    );
    host.git
        .dispatch(
            "gitPruneWorktrees",
            &json!({ "projectLocation": folder(&host.at("api")), "activeWorktreePaths": [] }),
        )
        .unwrap();
    assert!(!unused.exists());
    assert_eq!(branch_of(&fix.join("api")), "fix");
    // Nor can one checkout be taken out of the folder.
    let request = json!({ "projectLocation": folder(&host.at("api")),
        "path": fix.join("api"), "force": true });
    let refused = host.set.remove_requested(&request).unwrap().unwrap_err();
    assert_eq!(refused.code, "repository_in_thread_folder");
}

#[test]
fn a_moved_branch_is_shown_and_restored_only_when_nothing_is_lost() {
    let host = Host::new(&["api"]);
    let fix = host.create(&["api"]);
    let api = fix.join("api");
    let restore = || {
        host.run(
            "restoreRepositoryBranch",
            json!({ "worktreePath": fix, "repositoryId": "api" }),
        )
    };
    run_git(&api, &["switch", "--quiet", "-c", "elsewhere"]);
    let listed = host.list(&fix);
    assert_eq!(listed[0]["branch"], "fix");
    assert_eq!(listed[0]["currentBranch"], "elsewhere");
    write(api.join("new"), "work");
    let refused = restore().unwrap_err();
    assert_eq!(refused.code, "repository_branch_restore_refused");
    run_git(&api, &["switch", "--quiet", "--detach"]);
    commit_all(&api);
    let refused = restore().unwrap_err();
    assert!(refused.message.contains("on no branch"), "{refused:?}");
    run_git(&api, &["branch", "saved"]);
    assert_eq!(restore().unwrap()["currentBranch"], "fix");
    run_git(&api, &["switch", "--quiet", "--detach"]);
    run_git(&api, &["branch", "-D", "fix"]);
    assert!(restore().unwrap_err().message.contains("does not exist"));

    std::fs::remove_dir_all(&api).unwrap();
    assert_eq!(host.list(&fix)[0]["missing"], true);
}

/// How the root repository knows the repository `api` inside it.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Nested {
    /// Only a thread folder ignores it, through our exclude file.
    Unknown,
    /// The project's own `.gitignore` lists it.
    Ignored,
    Submodule,
}

const NESTED: [Nested; 3] = [Nested::Unknown, Nested::Ignored, Nested::Submodule];

impl Host {
    /// A root with `api` in it, and with `logs/keep`, a tracked file in an
    /// ignored folder.
    fn with_nested(nested: Nested) -> Self {
        let host = if nested == Nested::Submodule {
            Self::superproject()
        } else {
            Self::new(&["", "api"])
        };
        let root = host.at("");
        let own = if nested == Nested::Ignored {
            "/api/\n"
        } else {
            ""
        };
        write(root.join(".gitignore"), &format!("logs/\n{own}"));
        write(root.join("logs/keep"), "tracked");
        run_git(&root, &["add", ".gitignore"]);
        run_git(&root, &["add", "-f", "logs/keep"]);
        run_git(&root, &["commit", "--quiet", "-m", "ignore"]);
        write(root.join("logs/junk"), "ignored");
        if nested == Nested::Ignored {
            // Nobody searches ignored folders, so the user added it.
            host.add_folder("acme-workspace/api");
        }
        host
    }

    /// The thread `t`, in the main checkout or in `worktree`.
    fn thread(&self, worktree: Option<&Path>) {
        let mut thread = json!({ "id": "t", "projectId": "p", "title": "Thread",
            "agentKind": "codex", "config": {}, "status": "inactive", "attention": "none",
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z" });
        if let Some(path) = worktree {
            thread["worktreePath"] = json!(path);
        }
        let params = json!({ "thread": thread, "sortOrder": 0 });
        self.db.execute_op("upsert_thread", &params).unwrap();
    }

    fn api(&self) -> String {
        let listed = self.repositories.list("p", true).unwrap();
        let api = listed.repositories.iter().find(|entry| entry.name == "api");
        api.unwrap().id.clone()
    }

    fn root_worktree(&self, branch: &str, extra: Value) -> PathBuf {
        let mut payload = json!({ "projectLocation": folder(&self.at("")), "branch": branch,
            "createBranch": true, "startPoint": "main" });
        for (key, value) in extra.as_object().unwrap() {
            payload[key] = value.clone();
        }
        let made = self.git.dispatch("gitAddWorktree", &payload).unwrap();
        PathBuf::from(made["path"].as_str().unwrap())
    }

    fn add_api(&self, fix: &Path) {
        self.run(
            "addWorktreeRepositories",
            json!({ "worktreePath": fix, "selections": select(&[&self.api()]),
                "operationKey": "add" }),
        )
        .unwrap();
    }
}

/// No snapshot may hold an ignored file or a repository, apart from the pins
/// of submodules.
fn assert_snapshots(root: &Path, nested: Nested) {
    let refs = output(
        root,
        &["for-each-ref", "--format=%(refname)", "refs/poracode"],
    );
    assert!(refs.lines().count() > 0);
    for name in refs.lines() {
        let tree = output(root, &["ls-tree", "-r", name]);
        assert!(!tree.contains("logs/junk"), "{nested:?} {tree}");
        assert!(tree.contains("logs/keep"), "{nested:?} {tree}");
        assert_eq!(
            tree.contains("160000"),
            nested == Nested::Submodule,
            "{nested:?} {tree}"
        );
    }
}

/// Three turns the way the host records them, then back to the second.
fn rewind_the_second_turn(host: &Host, at: &Path, nested: Nested) {
    let checkpoints = CheckpointSet::new(
        Arc::clone(&host.db),
        Arc::clone(&host.repositories),
        Arc::clone(&host.git),
    );
    let call = |method: &str, item: &str, base: Option<&str>| {
        let mut payload = json!({ "threadId": "t", "projectLocation": folder(at),
            "checkpointItemId": item });
        if let Some(base) = base {
            payload["baseCheckpointItemId"] = json!(base);
        }
        checkpoints
            .run(method, &payload)
            .unwrap()
            .unwrap_or_else(|error| unreachable!("{nested:?} {method} {item}: {}", error.message))
    };
    let edit = |turn: &str| {
        for folder in [at.to_owned(), at.join("api")] {
            write(folder.join("file"), turn);
            write(folder.join(format!("new-{turn}")), turn);
        }
        write(at.join("logs/keep"), turn);
    };
    let branches = [branch_of(at), branch_of(&at.join("api"))];
    for turn in ["one", "two", "three"] {
        call("createFileCheckpoint", turn, None);
        edit(turn);
        let end = format!("end-{turn}");
        let done = call("finalizeFileCheckpoint", &end, Some(turn));
        let changed = done["checkpoint"]["changedFiles"].to_string();
        assert!(changed.contains(&format!("new-{turn}")), "{changed}");
        assert!(changed.contains("logs/keep"), "{nested:?} {changed}");
    }
    assert_snapshots(at, nested);
    call("restoreFileCheckpoint", "two", None);
    for folder in [at.to_owned(), at.join("api")] {
        assert_eq!(read(folder.join("file")), "one", "{nested:?}");
        assert!(folder.join("new-one").exists() && !folder.join("new-two").exists());
        assert!(!folder.join("new-three").exists());
    }
    assert_eq!(read(at.join("logs/keep")), "one");
    assert_eq!([branch_of(at), branch_of(&at.join("api"))], branches);
    checkpoints.stop();
}

#[test]
fn checkpoints_and_rewind_work_in_a_thread_folder() {
    for nested in NESTED {
        let host = Host::with_nested(nested);
        let fix = host.create(&[&host.api()]);
        host.thread(Some(&fix));
        write(fix.join("logs/junk"), "ignored");
        let main = status(&host.at(""));
        rewind_the_second_turn(&host, &fix, nested);
        assert_eq!(read(fix.join("logs/junk")), "ignored");
        assert_eq!(status(&host.at("api")), "");
        assert_eq!(status(&host.at("")), main);
    }
}

#[test]
fn checkpoints_and_rewind_work_in_the_main_checkout() {
    for nested in NESTED {
        let host = Host::with_nested(nested);
        host.thread(None);
        rewind_the_second_turn(&host, &host.dir.path().join(PROJECT), nested);
        assert_eq!(read(host.at("logs/junk")), "ignored");
    }
}

#[test]
fn a_file_the_root_tracks_inside_another_repository_is_left_to_that_one() {
    let host = Host::new(&[""]);
    write(host.at("api/legacy"), "old");
    commit_all(&host.at(""));
    repository(&host.at("api"));
    write(host.at(".gitignore"), "/api/\n");
    commit_all(&host.at(""));
    write(host.at("file"), "edited");
    write(host.at("api/legacy"), "edited");
    write(host.at("api/file"), "edited");
    let place = json_place(&host.at(""));
    let commit = host
        .git
        .write_snapshot(&place, "refs/poracode/test", "test", &["api".to_owned()])
        .unwrap();
    let root = host.at("");
    assert_eq!(
        output(&root, &["show", &format!("{commit}:api/legacy")]),
        "old"
    );
    assert_eq!(
        output(&root, &["show", &format!("{commit}:file")]),
        "edited"
    );
    let tree = output(&root, &["ls-tree", "-r", &commit]);
    assert!(
        !tree.contains("160000") && !tree.contains("api/file"),
        "{tree}"
    );
}

#[test]
fn a_repository_added_later_takes_part_in_checkpoints() {
    for nested in NESTED {
        let host = Host::with_nested(nested);
        let fix = host.root_worktree("fix", json!({}));
        host.add_api(&fix);
        host.thread(Some(&fix));
        rewind_the_second_turn(&host, &fix, nested);
    }
}

#[test]
fn changes_move_whatever_the_root_ignores() {
    for nested in NESTED {
        let host = Host::with_nested(nested);
        let edited = [host.at(""), host.at("api")];
        for folder in &edited {
            write(folder.join("file"), "edited");
            write(folder.join("new"), "untracked");
        }
        write(host.at("logs/keep"), "edited");
        let moved = host
            .create_with(&[&host.api()], json!({ "transferUncommitted": true }))
            .unwrap_or_else(|error| unreachable!("{nested:?}: {}", error.message));
        let moved = PathBuf::from(moved["worktreePath"].as_str().unwrap());
        for folder in [moved.clone(), moved.join("api")] {
            assert_eq!(read(folder.join("file")), "edited");
            assert_eq!(read(folder.join("new")), "untracked");
        }
        assert_eq!(read(moved.join("logs/keep")), "edited");
        assert!(!moved.join("logs/junk").exists());
        for folder in &edited {
            assert_eq!(read(folder.join("file")), "committed");
            assert!(!folder.join("new").exists());
        }
        assert_eq!(read(host.at("logs/junk")), "ignored");
    }
}

#[test]
fn a_worktree_that_poracode_made_in_another_place_is_removed_completely() {
    let host = Host::with_nested(Nested::Ignored);
    let place = host.dir.path().join("elsewhere");
    let fix = host.root_worktree("fix", json!({ "worktreeRoot": place }));
    assert!(fix.starts_with(&place), "{fix:?}");
    host.add_api(&fix);
    write(fix.join("notes"), "work");
    assert_eq!(
        host.inspect(&fix).unwrap()[0],
        (String::new(), 1, 0),
        "the root is checked"
    );
    assert!(host.remove(&fix, false).is_err());
    host.remove(&fix, true).unwrap();
    assert!(!fix.exists());
    host.assert_clean(&[host.at(""), host.at("api")]);
}

#[test]
fn a_worktree_the_user_made_stays_but_is_checked() {
    let host = Host::with_nested(Nested::Ignored);
    // The branch came from Poracode, the worktree did not.
    let first = host.root_worktree("fix", json!({}));
    run_git(
        &host.at(""),
        &["worktree", "remove", first.to_str().unwrap()],
    );
    let own = host.dir.path().join("own");
    run_git(
        &host.at(""),
        &["worktree", "add", "--quiet", own.to_str().unwrap(), "fix"],
    );
    host.add_api(&own);
    write(own.join("notes"), "work");
    let seen = host.seen(&own);
    assert_eq!(seen[0]["repositoryId"], "");
    assert_eq!(
        (&seen[0]["uncommitted"], &seen[0]["kept"]),
        (&json!(1), &json!(true))
    );
    assert!(seen[1].get("kept").is_none(), "{seen}");
    let refused = host.remove(&own, false).unwrap_err();
    assert!(refused.message.contains("stays"), "{}", refused.message);
    host.remove(&own, true).unwrap();
    assert_eq!(read(own.join("notes")), "work");
    assert!(!own.join("api").exists());
    assert_eq!(branch_of(&own), "fix");
    assert!(host.rows().is_empty());
    // It is an ordinary worktree again.
    assert_eq!(own_settings(&own), "");
}

/// What a worktree's own config says about submodules and ignored files.
fn own_settings(worktree: &Path) -> String {
    let pattern = r"^(submodule\..*|core\.excludesfile)$";
    let read = std::process::Command::new("git")
        .args(["config", "--worktree", "--get-regexp", pattern])
        .current_dir(worktree)
        .output()
        .unwrap();
    String::from_utf8(read.stdout).unwrap()
}

#[test]
fn the_root_does_not_repeat_what_its_repositories_show() {
    let host = Host::superproject();
    let read = |at: &Path, method: &str, extra: Value| {
        let mut payload = json!({ "projectLocation": folder(at) });
        for (key, value) in extra.as_object().unwrap() {
            payload[key] = value.clone();
        }
        host.git.dispatch(method, &payload).unwrap()
    };
    let unstaged = |at: &Path, detail: &str| -> Vec<String> {
        let state = read(at, "getGitStatus", json!({ "detail": detail }));
        let files = state["unstaged"].as_array().unwrap();
        files
            .iter()
            .map(|file| file["path"].as_str().unwrap().to_owned())
            .collect()
    };
    let fix = host.create(&["api", "libs/web-app"]);
    for at in [host.at(""), fix] {
        write(at.join("api/file"), "edited");
        write(at.join("libs/web-app/new"), "untracked");
        for detail in ["full", "summary"] {
            assert_eq!(unstaged(&at, detail), [""; 0], "{at:?} {detail}");
        }
        let diff = read(&at, "getGitDiffBatch", json!({}));
        assert_eq!(diff["unstaged"], json!({}), "{diff}");
        let diff = read(&at, "getGitDiff", json!({ "filePath": "api" }));
        assert_eq!(diff["diff"], "", "{diff}");
        // A new commit in the submodule changes the root.
        commit_all(&at.join("api"));
        for detail in ["full", "summary"] {
            assert_eq!(unstaged(&at, detail), ["api"], "{at:?} {detail}");
        }
        let diff = read(&at, "getGitDiffBatch", json!({}));
        assert!(
            diff["unstaged"]["api"]
                .to_string()
                .contains("Subproject commit"),
            "{diff}"
        );
    }
}

#[test]
fn errors_name_the_repository_and_leave_git_text_out() {
    let host = Host::with_nested(Nested::Ignored);
    write(host.at("api/file"), "edited");
    // Git cannot read this repository any more.
    write(host.at("api/.git/index"), "broken");
    let error = host
        .create_with(&[&host.api()], json!({ "transferUncommitted": true }))
        .unwrap_err();
    assert_eq!(
        error.message,
        "api: its uncommitted changes could not be copied."
    );

    host.thread(None);
    let checkpoints = CheckpointSet::new(
        Arc::clone(&host.db),
        Arc::clone(&host.repositories),
        Arc::clone(&host.git),
    );
    let payload = json!({ "threadId": "t", "checkpointItemId": "one",
        "projectLocation": folder(&host.dir.path().join(PROJECT)) });
    let error = checkpoints
        .run("createFileCheckpoint", &payload)
        .unwrap()
        .unwrap_err();
    assert_eq!(error.message, "api: its files could not be saved.");
}

/// Leaves `operation` waiting in `folder`, with its result in the index and no
/// conflict left.
fn start_operation(folder: &Path, operation: &str) {
    run_git(folder, &["switch", "--quiet", "-c", "other"]);
    write(folder.join("file"), "other");
    commit_all(folder);
    run_git(folder, &["switch", "--quiet", "main"]);
    for text in ["first", "second"] {
        write(folder.join("file"), text);
        commit_all(folder);
    }
    let args: &[&str] = match operation {
        "merge" => &["merge", "--no-edit", "other"],
        "rebase" => &["rebase", "other"],
        "cherry-pick" => &["cherry-pick", "other"],
        "revert" => &["revert", "--no-edit", "HEAD~1"],
        _ => &["bisect", "start"],
    };
    // All but the bisect stop at a conflict.
    let stopped = std::process::Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
        .args(args)
        .current_dir(folder)
        .output()
        .unwrap();
    assert_eq!(stopped.status.success(), operation == "bisect");
    write(folder.join("file"), "resolved");
    run_git(folder, &["add", "file"]);
}

#[test]
fn changes_of_an_unfinished_operation_stay_where_they_are() {
    for operation in ["merge", "rebase", "cherry-pick", "revert", "bisect"] {
        for (at, name) in [("", PROJECT), ("api", "api")] {
            let host = Host::new(&["", "api"]);
            let source = if at.is_empty() {
                host.dir.path().join(PROJECT)
            } else {
                host.at(at)
            };
            host.thread(None);
            let checkpoints = CheckpointSet::new(
                Arc::clone(&host.db),
                Arc::clone(&host.repositories),
                Arc::clone(&host.git),
            );
            let checkpoint = |method: &str| {
                let payload = json!({ "threadId": "t", "checkpointItemId": "one",
                    "projectLocation": folder(&host.dir.path().join(PROJECT)) });
                checkpoints.run(method, &payload).unwrap()
            };
            checkpoint("createFileCheckpoint").unwrap();
            start_operation(&source, operation);
            let before = status(&source);

            let payload = json!({ "selections": select(&["api"]) });
            let early = host.set.check_changes("p", &payload).unwrap_err();
            let late = host
                .create_with(&["api"], json!({ "transferUncommitted": true }))
                .unwrap_err();
            for refused in [early, late] {
                assert_eq!(refused.code, "repository_changes_not_movable");
                assert_eq!(
                    refused.message,
                    format!("{name}: finish or abort the {operation} before moving its changes.")
                );
            }
            let refused = checkpoint("restoreFileCheckpoint").unwrap_err();
            assert!(
                refused.message.contains(name) && refused.message.contains(operation),
                "{}",
                refused.message
            );
            assert_eq!(status(&source), before);
            assert_eq!(read(source.join("file")), "resolved");
            assert!(host.rows().is_empty());
            // Without the changes nothing leaves the checkout.
            host.create(&["", "api"]);
            assert_eq!(status(&source), before);
            checkpoints.stop();
        }
    }
}

#[test]
fn repositories_keep_the_order_in_which_they_were_picked() {
    let host = Host::new(&[]);
    let names: Vec<String> = (0..12)
        .map(|at| format!("part-{}", (at * 7) % 12))
        .collect();
    let paths: Vec<PathBuf> = names
        .iter()
        .map(|name| host.dir.path().join(name))
        .collect();
    paths.iter().for_each(|path| repository(path));
    let project = host
        .run(
            "createProjectFromFolders",
            json!({ "name": "Acme", "paths": paths }),
        )
        .unwrap();
    let id = project["id"].as_str().unwrap();
    let listed = host.repositories.list(id, false).unwrap().repositories;
    let order: Vec<&String> = listed.iter().map(|entry| &entry.name).collect();
    assert_eq!(order, names.iter().collect::<Vec<_>>());

    // A thread lists them the same way, however the request names them.
    let ids: Vec<&str> = listed.iter().rev().map(|entry| entry.id.as_str()).collect();
    let made = host.create_with(&ids, json!({ "projectId": id })).unwrap();
    let thread = host
        .run(
            "listWorktreeRepositories",
            json!({ "projectId": id, "worktreePath": made["worktreePath"] }),
        )
        .unwrap();
    let order: Vec<&str> = thread
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["name"].as_str().unwrap())
        .collect();
    assert_eq!(order, names);
}

#[test]
fn a_project_is_made_from_folders_or_not_at_all() {
    let host = Host::new(&[]);
    let [api, web] = ["one/api", "two/web-app"].map(|name| {
        let path = host.dir.path().join(name);
        repository(&path);
        path
    });
    let make = |paths: Value| {
        host.run(
            "createProjectFromFolders",
            json!({ "name": "Acme", "paths": paths }),
        )
    };
    let count = || {
        let projects = host.db.execute_op("read_projects", &json!({})).unwrap();
        projects.as_array().unwrap().len()
    };
    let folders = || {
        std::fs::read_dir(host.dir.path().join("data/projects"))
            .map_or(0, |entries| entries.count())
    };
    let before = count();
    assert!(make(json!([api, host.dir.path().join("two")])).is_err());
    assert_eq!(
        make(json!([api, api])).unwrap_err().code,
        "repository_already_added"
    );
    host.stop_at(Some(("project", false)));
    make(json!([api, web])).unwrap_err();
    host.stop_at(None);
    assert_eq!((count(), folders()), (before, 0));

    let project = make(json!([api, web])).unwrap();
    let id = project["id"].as_str().unwrap();
    let listed = host.repositories.list(id, false).unwrap();
    assert_eq!(listed.layout, Layout::Separate);
    assert_eq!(listed.repositories.len(), 2);
    assert_eq!(folders(), 1);
    let ids: Vec<&str> = listed
        .repositories
        .iter()
        .map(|entry| entry.id.as_str())
        .collect();
    let created = host.create_with(&ids, json!({ "projectId": id })).unwrap();
    assert!(
        Path::new(created["worktreePath"].as_str().unwrap())
            .join("api/file")
            .exists()
    );

    host.set.remove_project_folder(&project["location"]);
    assert_eq!(folders(), 0);
    host.set.remove_project_folder(&folder(&api));
    assert!(api.join("file").exists());
}

#[test]
fn a_home_folder_repository_does_not_claim_the_projects_poracode_made() {
    let home = tempfile::tempdir().unwrap();
    let own = home.path().join(".poracode/projects/acme-1");
    assert!(is_own_project_folder(&json_place(&own)));
    assert!(!is_own_project_folder(&json_place(&own.join("inner"))));
    assert!(!is_own_project_folder(&json_place(home.path())));
}

#[test]
fn moving_the_project_reconnects_its_thread_folders() {
    for host in [Host::new(&["api"]), Host::superproject()] {
        let fix = host.create(&["api"]);
        let next = host.dir.path().join("moved");
        std::fs::rename(host.at(""), &next).unwrap();
        let payload = json!({ "projectId": "p", "newLocation": folder(&next) });
        host.set.relocate(&payload).unwrap().unwrap();
        assert_eq!(branch_of(&fix.join("api")), "fix");
        assert_eq!(status(&fix.join("api")), "");
        assert!(
            host.rows()
                .iter()
                .all(|row| { Path::new(&row.source_path).starts_with(&next) })
        );
    }
}

#[test]
fn a_git_without_worktree_settings_is_refused_before_anything_is_made() {
    let host = Host::superproject();
    host.stop_at(Some(("old git", false)));
    let refused = host.create_with(&["api"], json!({})).unwrap_err();
    assert_eq!(
        (refused.status, refused.code.as_str()),
        (409, "repository_guard_unsupported")
    );
    host.assert_clean(&[host.at(""), host.at("api")]);
    let config = output(&host.at(""), &["config", "--list", "--local"]);
    assert!(!config.contains("worktreeconfig"), "{config}");

    // Without a root repository there is nothing to guard.
    let host = Host::new(&["api"]);
    host.stop_at(Some(("old git", false)));
    host.create(&["api"]);
}

#[test]
fn a_repository_that_is_no_submodule_stays_out_of_the_root() {
    let host = Host::new(&["", "libs/[web] app"]);
    let added = host.add_folder("uploads");
    let global = host.dir.path().join("global-ignore");
    write(&global, "*.log\n*.tmp");
    // The shared config stands in for the user's own.
    run_git(
        &host.at(""),
        &["config", "core.excludesFile", global.to_str().unwrap()],
    );
    let main = status(&host.at(""));
    assert!(main.contains("libs/"), "{main}");

    let fix = host.create(&["libs/[web] app", &added]);
    assert!(fix.join("uploads/file").exists() && fix.join("libs/[web] app/file").exists());
    assert_eq!(status(&fix), "");
    write(fix.join("debug.log"), "ignored by the user");
    write(fix.join("libs/own"), "the agent's");
    write(fix.join("web"), "the agent's");
    run_git(&fix, &["add", "-A"]);
    let staged = output(&fix, &["diff", "--cached", "--name-only"]);
    assert_eq!(staged, "libs/own\nweb\n");
    assert_eq!(status(&fix.join("uploads")), "");

    // Nothing changed for the main checkout or for another worktree.
    assert_eq!(status(&host.at("")), main);
    let exclude = std::fs::read_to_string(host.at(".git/info/exclude")).unwrap_or_default();
    assert!(!exclude.contains("uploads"), "{exclude}");
    let effective = |folder: &Path| output(folder, &["config", "--get", "core.excludesFile"]);
    assert_eq!(effective(&host.at("")).trim(), global.to_str().unwrap());
    let other = host.dir.path().join("other");
    let args = ["worktree", "add", "--quiet", "-b", "other"];
    run_git(
        &host.at(""),
        &[&args[..], &[other.to_str().unwrap()]].concat(),
    );
    assert_eq!(effective(&other).trim(), global.to_str().unwrap());

    // The user's later rules arrive with the next start of an agent.
    write(&global, "*.new\n");
    host.set.refresh_root("p", fix.to_str().unwrap()).unwrap();
    write(fix.join("x.new"), "");
    let now = status(&fix);
    assert!(!now.contains("x.new") && !now.contains("uploads"), "{now}");
    assert!(now.contains("debug.log"), "{now}");
}

#[test]
fn a_failed_addition_gives_the_root_its_normal_rules_back() {
    let host = Host::new(&[""]);
    let added = host.add_folder("uploads");
    let fix = host.create(&[""]);
    let request = json!({ "worktreePath": fix, "operationKey": "two",
        "selections": select(&[&added]) });
    host.stop_at(Some(("copy", false)));
    host.run("addWorktreeRepositories", request.clone())
        .unwrap_err();
    host.stop_at(None);
    let set = || output(&fix, &["config", "--list"]).contains("poracode-exclude");
    assert!(!set() && !fix.join("uploads").exists());
    host.run("addWorktreeRepositories", request).unwrap();
    assert!(set());
    assert_eq!(status(&fix), "");
}

#[test]
fn a_failed_addition_gives_the_root_its_submodule_commands_back() {
    let host = Host::superproject();
    let fix = host.create(&[""]);
    let before = output(&fix, &["config", "--list"]);
    host.stop_at(Some(("guard", false)));
    let request = json!({ "worktreePath": fix, "operationKey": "two",
        "selections": select(&["api"]) });
    host.run("addWorktreeRepositories", request).unwrap_err();
    host.stop_at(None);
    let settings = |list: &str| -> Vec<String> {
        let of_modules = |line: &&str| line.starts_with("submodule.");
        list.lines().filter(of_modules).map(str::to_owned).collect()
    };
    let after = output(&fix, &["config", "--list"]);
    assert_eq!(settings(&after), settings(&before));
}

#[test]
fn a_root_that_insists_on_the_folder_is_refused() {
    let host = Host::new(&[""]);
    write(host.at(".gitignore"), "/*\n!/uploads\n!/.gitignore\n");
    commit_all(&host.at(""));
    let added = host.add_folder("uploads");
    let refused = host.create_with(&[&added], json!({})).unwrap_err();
    assert!(refused.message.contains("uploads"), "{refused:?}");
    host.assert_clean(&[host.at("")]);
}
