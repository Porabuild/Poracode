//! Threads of a project with several repositories: moving one into its own
//! folder, and starting one without a client.
#![allow(clippy::unwrap_used)]

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::repository_tests::{Host, folder_with_a_thread};
use super::*;
use crate::command::{CommandError, Outcome};
use crate::native_supervisor::thread_folders::FolderRequest;
use crate::repositories::tests::{folder, git};
use crate::repositories::worktree_set::Parent;

fn project(host: &Host) -> PathBuf {
    host.dir.path().join("acme-workspace")
}

fn thread(host: &Host) -> Value {
    host.db
        .execute_op("read_thread", &json!({ "id": "t" }))
        .unwrap()
}

/// Every folder and branch that a thread of the project made.
fn traces(host: &Host) -> Vec<String> {
    let mut found: Vec<String> = host
        .db
        .worktree_repositories(None, Some("p"))
        .unwrap()
        .into_iter()
        .map(|row| row.checkout_path)
        .collect();
    for name in ["api", "web-app"] {
        let git_dir = project(host).join(name).join(".git");
        for branch in std::fs::read_dir(git_dir.join("refs/heads")).unwrap() {
            let branch = branch.unwrap().file_name();
            if branch != "main" {
                found.push(format!("{name}:{}", branch.to_string_lossy()));
            }
        }
        let trees = std::fs::read_dir(git_dir.join("worktrees"));
        found.extend(
            trees
                .into_iter()
                .flatten()
                .map(|t| format!("{:?}", t.unwrap())),
        );
    }
    found
}

/// Moves the thread, with a supervisor that starts agents only while
/// `starts` allows it. Returns the calls it got too.
fn move_thread(
    host: &Host,
    args: &Value,
    starts: impl Fn(&Value) -> bool,
) -> (Outcome<Value>, Vec<String>) {
    let calls = RefCell::new(Vec::new());
    let supervisor = |method: &str, payload: Value| {
        calls.borrow_mut().push(method.to_owned());
        Some(match method {
            "closeThreadConfirmed" => Ok(json!({ "confirmed": true })),
            "ensureThreadRunning" if starts(&payload) => Ok(json!({})),
            _ => Err(CommandError::new(
                500,
                "supervisor_error",
                "It did not start.",
            )),
        })
    };
    let moved = host.supervisor.move_thread_with(&supervisor, args, false);
    (moved, calls.into_inner())
}

fn request(key: &str) -> Value {
    json!({ "threadId": "t", "withChanges": true, "operationKey": key, "selections": [
        { "repositoryId": "api", "baseBranch": "main" },
        { "repositoryId": "web-app", "baseBranch": "main" },
    ] })
}

fn edit(host: &Host) {
    std::fs::write(project(host).join("api/file"), "edited").unwrap();
    std::fs::write(project(host).join("web-app/new"), "added").unwrap();
}

fn read(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap()
}

#[test]
fn a_thread_moves_with_the_changes_of_every_repository() {
    let host = folder_with_a_thread();
    edit(&host);
    let main = project(&host);
    // The sources keep their files until the agent runs in the new folder.
    let starts = |launch: &Value| {
        let at = PathBuf::from(launch["projectLocation"]["path"].as_str().unwrap());
        assert_ne!(at, main);
        read(&main.join("api/file")) == "edited" && read(&at.join("api/file")) == "edited"
    };
    let (moved, calls) = move_thread(&host, &request("one"), starts);
    let moved = moved.unwrap_or_else(|error| unreachable!("{}", error.message));
    assert_eq!(calls, ["closeThreadConfirmed", "ensureThreadRunning"]);
    let path = PathBuf::from(moved["worktreePath"].as_str().unwrap());
    let mut keys: Vec<&String> = moved.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(
        keys,
        ["branch", "changesTransferred", "threadId", "worktreePath"]
    );
    assert_eq!(moved["changesTransferred"], true);
    let row = thread(&host);
    assert_eq!(
        (&row["worktreePath"], &row["worktreeBranch"]),
        (&moved["worktreePath"], &moved["branch"])
    );
    assert_eq!(read(&path.join("web-app/new")), "added");
    assert_eq!(read(&main.join("api/file")), "committed");
    assert!(!main.join("web-app/new").exists());

    // The same request again answers the same and moves nothing.
    let (again, calls) = move_thread(&host, &request("one"), |_| false);
    assert_eq!(
        again.unwrap_or_else(|error| unreachable!("{}", error.message)),
        moved
    );
    assert!(calls.is_empty(), "{calls:?}");
    let (refused, _) = move_thread(&host, &request("two"), |_| true);
    assert_eq!(refused.unwrap_err().code, "thread_not_movable");
}

#[test]
fn a_move_whose_agent_does_not_start_changes_nothing() {
    let host = folder_with_a_thread();
    edit(&host);
    let before = thread(&host);
    let main = project(&host);
    let in_main = |launch: &Value| {
        launch["projectLocation"]["path"].as_str() == Some(&*main.to_string_lossy())
    };
    let (failed, calls) = move_thread(&host, &request("one"), in_main);
    let failed = failed.unwrap_err();
    assert!(
        failed
            .message
            .contains("The thread and all files are as they were."),
        "{}",
        failed.message
    );
    // Started again where it was.
    assert_eq!(calls.last().unwrap(), "ensureThreadRunning");
    let after = thread(&host);
    for key in ["worktreePath", "worktreeBranch", "projectId", "sessionRef"] {
        assert_eq!(after[key], before[key], "{key}");
    }
    assert_eq!(read(&main.join("api/file")), "edited");
    assert_eq!(read(&main.join("web-app/new")), "added");
    assert_eq!(traces(&host), Vec::<String>::new());
    // The key is free again.
    let (moved, _) = move_thread(&host, &request("one"), |_| true);
    assert!(moved.is_ok());
}

#[test]
fn a_move_that_cannot_make_the_folder_changes_nothing() {
    let host = folder_with_a_thread();
    edit(&host);
    let mut bad = request("one");
    bad["selections"][1]["baseBranch"] = json!("release");
    let (failed, calls) = move_thread(&host, &bad, |_| true);
    let failed = failed.unwrap_err();
    assert_eq!(failed.code, "repository_branch_missing", "{failed:?}");
    assert_eq!(calls, ["closeThreadConfirmed", "ensureThreadRunning"]);
    assert!(thread(&host)["worktreePath"].is_null());
    assert_eq!(traces(&host), Vec::<String>::new());
    assert_eq!(read(&project(&host).join("api/file")), "edited");

    // Refused before the agent stops.
    bad["selections"][1]["repositoryId"] = json!("gone");
    let (failed, calls) = move_thread(&host, &bad, |_| true);
    assert!(failed.is_err() && calls.is_empty(), "{calls:?}");
}

#[test]
fn a_merge_in_progress_stops_a_move_with_changes_before_the_agent_stops() {
    let host = folder_with_a_thread();
    edit(&host);
    let merge = project(&host).join("web-app/.git/MERGE_HEAD");
    std::fs::write(&merge, "").unwrap();
    let (refused, calls) = move_thread(&host, &request("one"), |_| true);
    let refused = refused.unwrap_err();
    assert_eq!(
        (refused.status, refused.message.as_str()),
        (
            409,
            "web-app: finish or abort the merge before moving its changes."
        )
    );
    assert!(calls.is_empty(), "{calls:?}");
    assert_eq!(traces(&host), Vec::<String>::new());

    let mut without = request("two");
    without["withChanges"] = json!(false);
    let (moved, _) = move_thread(&host, &without, |_| true);
    assert!(moved.is_ok(), "{moved:?}");
    assert_eq!(read(&project(&host).join("web-app/new")), "added");
    assert!(merge.exists());
}

#[test]
fn moving_a_thread_needs_the_scope_that_changes_projects() {
    let host = folder_with_a_thread();
    let reader = host.token(&["session:read"]);
    let (status, _) = host.call(&reader, "moveThreadToRepositoryWorktree", request("one"));
    assert_eq!(status, 403);
    let operator = host.token(&["session:read", "session:operate"]);
    let mut unknown = request("one");
    unknown["threadId"] = json!("nobody");
    let (status, refused) = host.call(&operator, "moveThreadToRepositoryWorktree", unknown);
    assert_eq!(
        (status, &refused["error"]["code"]),
        (404, &json!("thread_not_found")),
        "{refused}"
    );
}

fn ask<'a>(repositories: Option<&'a Value>, parent: Parent<'a>, key: &'a str) -> FolderRequest<'a> {
    FolderRequest {
        project_id: "p",
        repositories,
        parent,
        branch: None,
        key,
        with_changes: false,
    }
}

fn names(path: &str) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(path)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[test]
fn a_child_gets_the_repositories_of_its_parent_and_a_missing_one_is_an_error() {
    let host = folder_with_a_thread();
    let api = json!([{ "repositoryId": "api" }]);
    let make = |request: &FolderRequest<'_>| host.supervisor.make_thread_folder(request);
    let parent = make(&ask(Some(&api), Parent::None, "one"))
        .unwrap_or_else(|error| unreachable!("{}", error.message));
    let both =
        json!([{ "repositoryId": "api" }, { "repositoryId": "web-app", "baseBranch": "main" }]);
    let last = make(&ask(Some(&both), Parent::None, "two"))
        .unwrap_or_else(|error| unreachable!("{}", error.message));
    assert_eq!(names(&last.path), ["api", "web-app"]);
    let child = make(&ask(None, Parent::Worktree(&parent.path), "three"))
        .unwrap_or_else(|error| unreachable!("{}", error.message));
    assert_eq!(names(&child.path), ["api"]);
    let again = make(&ask(None, Parent::Worktree(&parent.path), "three"))
        .unwrap_or_else(|error| unreachable!("{}", error.message));
    assert_eq!(again.path, child.path);

    let before = traces(&host);
    let gone = json!([{ "repositoryId": "api" }, { "repositoryId": "gone" }]);
    assert!(make(&ask(Some(&gone), Parent::None, "four")).is_err());
    // The last choice was both. One is deleted now.
    host.db
        .set_project_repository_selection("p", &["api".to_owned(), "web-app".to_owned()])
        .unwrap();
    std::fs::rename(project(&host).join("web-app"), host.dir.path().join("away")).unwrap();
    host.supervisor
        .try_dispatch(
            "listProjectRepositories",
            &json!({ "projectId": "p", "refresh": true }),
        )
        .unwrap()
        .unwrap();
    assert!(make(&ask(None, Parent::None, "five")).is_err());
    std::fs::rename(host.dir.path().join("away"), project(&host).join("web-app")).unwrap();
    assert_eq!(traces(&host), before);
}

#[test]
fn a_scheduled_run_gets_its_own_folder_once_repositories_were_chosen() {
    let host = folder_with_a_thread();
    let make = |stored: Option<&Value>, key: &str| {
        host.supervisor
            .make_scheduled_folder("p", stored, key)
            .unwrap_or_else(|error| unreachable!("{}", error.message))
    };
    assert!(make(None, "one").is_none(), "nobody chose any yet");
    let api = json!([{ "repositoryId": "api" }]);
    let stored = make(Some(&api), "two").unwrap();
    assert_eq!(names(&stored.path), ["api"]);
    let last = make(None, "three").unwrap();
    assert_eq!(names(&last.path), ["api"]);
    let left = host
        .supervisor
        .remove_thread_folder_of(&last, "It did not start.".to_owned());
    assert_eq!(left, "It did not start.");
    assert!(!Path::new(&last.path).exists() && Path::new(&stored.path).exists());

    // All that was chosen is gone: still an own folder, with the default.
    host.db
        .set_project_repository_selection("p", &[String::new(), "gone".to_owned()])
        .unwrap();
    let default = make(None, "four").unwrap();
    assert_eq!(names(&default.path), ["api", "web-app"]);
}

/// The worktree of a pull request starts with the project's own repository.
#[test]
fn a_worktree_gets_the_last_chosen_repositories_or_stays_as_it_was() {
    let host = folder_with_a_thread();
    let main = project(&host);
    git(&main, &["init", "--quiet", "-b", "main"]);
    std::fs::write(main.join(".gitignore"), "/api/\n/web-app/\n").unwrap();
    git(&main, &["add", ".gitignore"]);
    git(&main, &["commit", "--quiet", "-m", "root"]);
    let tree = host.dir.path().join("trees").join("pr");
    let path = tree.to_string_lossy().into_owned();
    git(&main, &["worktree", "add", "--quiet", "-b", "pr", &path]);
    let complete = || host.supervisor.complete_worktree("p", &path);
    // A repository that the user added to the project.
    let shared = host.dir.path().join("shared");
    std::fs::rename(main.join("api"), &shared).unwrap();
    let listed = host
        .supervisor
        .try_dispatch(
            "addProjectRepository",
            &json!({ "projectId": "p", "path": shared }),
        )
        .unwrap()
        .unwrap();
    let id = listed["repositories"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["source"] == "added")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(!complete().unwrap(), "nobody chose any yet");
    let choose = |ids: &[&str]| {
        let ids: Vec<String> = ids.iter().map(|id| (*id).to_owned()).collect();
        host.db.set_project_repository_selection("p", &ids).unwrap();
    };
    choose(&[&id, "gone"]);
    let refused = complete().map_err(|error| error.code);
    assert_eq!(refused, Err("repository_not_found".to_owned()));
    let before = names(&path);
    assert_eq!(before, [".git", ".gitignore"]);
    choose(&[&id]);
    assert!(complete().unwrap());
    let rows = host.db.worktree_repositories(Some(&path), None).unwrap();
    assert_eq!(rows.len(), 2);
    assert!(
        rows.iter()
            .all(|row| Path::new(&row.checkout_path).exists())
    );
}

#[test]
fn an_experiment_in_several_repositories_is_refused() {
    let host = folder_with_a_thread();
    let payload = json!({ "projectLocation": folder(&project(&host)) });
    let refused = host
        .supervisor
        .try_dispatch("createExperimentWorktrees", &payload)
        .unwrap()
        .unwrap_err();
    assert!(
        refused.contains("only in projects with one repository"),
        "{refused}"
    );
    assert_eq!(traces(&host), Vec::<String>::new());
}

/// Each script runs in its checkout and finds the project's main checkout.
#[test]
fn every_repository_runs_its_own_setup_script() {
    let host = folder_with_a_thread();
    let script = if cfg!(windows) {
        "[IO.File]::WriteAllText((Join-Path $PWD 'ran.tmp'), $env:PORACODE_PROJECT_ROOT)\nMove-Item -Force ran.tmp ran.txt"
    } else {
        "printf %s \"$PORACODE_PROJECT_ROOT\" > ran.tmp; mv ran.tmp ran.txt"
    };
    for id in ["api", "web-app"] {
        host.supervisor
            .try_dispatch(
                "updateProjectRepository",
                &json!({ "projectId": "p", "repositoryId": id, "patch": { "setupScript": script } }),
            )
            .unwrap()
            .unwrap();
    }
    let both = json!([{ "repositoryId": "api" }, { "repositoryId": "web-app" }]);
    let made = host
        .supervisor
        .make_thread_folder(&ask(Some(&both), Parent::None, "one"))
        .unwrap_or_else(|error| unreachable!("{}", error.message));
    let saved = host
        .db
        .execute_op("read_project", &json!({ "id": "p" }))
        .unwrap();
    host.supervisor
        .start_repository_setups(&saved, &made.path)
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    for name in ["api", "web-app"] {
        let mark = Path::new(&made.path).join(name).join("ran.txt");
        while !mark.exists() {
            assert!(Instant::now() < deadline, "{name} was not set up");
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(read(&mark), project(&host).to_string_lossy());
        assert!(!project(&host).join(name).join("ran.txt").exists());
    }
}

/// The test host cannot start a real agent, so this is the failing half: what
/// the request made is gone, and nothing falls back to the main checkout.
#[test]
fn a_start_that_names_repositories_leaves_nothing_when_it_fails() {
    let host = folder_with_a_thread();
    let operator = host.token(&["session:read", "session:operate"]);
    let start = |id: &str, repositories: Value| {
        let body = json!({ "kind": "start", "projectId": "p", "title": "T",
            "agentKind": "sample", "presentationMode": "gui", "prompt": "go",
            "config": { "model": "m" }, "repositories": repositories,
            "userMessageItemId": "message" });
        let command = ("x-poracode-command-id".to_owned(), format!("command-{id}"));
        host.post(
            &operator,
            &format!("/api/threads/{id}/command"),
            &[command],
            &body,
        )
    };
    let (status, refused) = start("n", json!([{ "repositoryId": "gone" }]));
    assert_eq!(status, 404, "{refused}");
    assert_eq!(refused["error"]["code"], "repository_not_found");
    assert!(!host.db.thread_exists("n"));
    assert_eq!(traces(&host), Vec::<String>::new());
    let (status, refused) = start("m", json!([{ "repositoryId": "api" }]));
    assert_ne!(status, 200, "{refused}");
    let row = host
        .db
        .execute_op("read_thread", &json!({ "id": "m" }))
        .unwrap();
    if row.is_null() {
        assert_eq!(traces(&host), Vec::<String>::new(), "{refused}");
    } else {
        // A saved thread keeps the folder it names.
        assert_eq!(names(row["worktreePath"].as_str().unwrap()), ["api"]);
        let first = host
            .db
            .checkpoint_repositories("m", Some("message"))
            .unwrap();
        assert_eq!(first.len(), 1, "{refused}");
    }
    git(&project(&host).join("api"), &["status", "--short"]);
}
