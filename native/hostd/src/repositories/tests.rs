#![allow(clippy::unwrap_used)]

use std::path::Path;

use super::*;

pub(crate) fn git(folder: &Path, args: &[&str]) {
    let output = std::process::Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
        .args(["-c", "commit.gpgsign=false"])
        .args(args)
        .current_dir(folder)
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
}

/// The least that Git accepts as a repository.
pub(crate) fn make_repository(folder: &Path) {
    let git = folder.join(".git");
    std::fs::create_dir_all(git.join("objects")).unwrap();
    std::fs::create_dir_all(git.join("refs")).unwrap();
    std::fs::write(git.join("HEAD"), "ref: refs/heads/main\n").unwrap();
}

pub(crate) fn folder(path: &Path) -> Value {
    json!({ "kind": if cfg!(windows) { "windows" } else { "posix" }, "path": path })
}

pub(crate) fn seed_project(db: &EmbeddedDb, id: &str, path: &Path) {
    let project = json!({ "id": id, "name": id, "createdAt": "2026-01-01T00:00:00.000Z",
        "location": folder(path) });
    db.execute_op(
        "upsert_project",
        &json!({ "project": project, "sortOrder": 0 }),
    )
    .unwrap();
}

struct Host {
    db: Arc<EmbeddedDb>,
    events: Arc<EventBus>,
    repositories: Repositories,
    // Dropped last: Windows cannot delete a folder with open files in it.
    dir: tempfile::TempDir,
}

impl Host {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
        let events = Arc::new(EventBus::new());
        let project = dir.path().join("acme-workspace");
        std::fs::create_dir(&project).unwrap();
        seed_project(&db, "p", &project);
        Self {
            repositories: Repositories::new(Arc::clone(&db), Arc::clone(&events)),
            dir,
            db,
            events,
        }
    }

    fn at(&self, path: &str) -> std::path::PathBuf {
        self.dir.path().join(path)
    }

    fn run(&self, method: &str, mut payload: Value) -> Outcome<Value> {
        payload["projectId"] = json!("p");
        self.repositories.run(method, &payload).unwrap()
    }

    fn list(&self) -> Value {
        self.run("listProjectRepositories", json!({})).unwrap()
    }

    fn add(&self, path: &str) -> Outcome<Value> {
        self.run("addProjectRepository", json!({ "path": self.at(path) }))
    }

    fn update(&self, id: &str, patch: Value) -> Outcome<Value> {
        self.run(
            "updateProjectRepository",
            json!({ "repositoryId": id, "patch": patch }),
        )
    }
}

fn column<'v>(result: &'v Value, key: &str) -> Vec<&'v str> {
    result["repositories"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry[key].as_str().unwrap())
        .collect()
}

#[test]
fn a_project_with_one_repository_stays_single() {
    let host = Host::new();
    assert_eq!(host.list()["layout"], "single");
    assert_eq!(host.list()["repositories"], json!([]));
    make_repository(&host.at("acme-workspace"));
    let result = host.list();
    assert_eq!(result["layout"], "single");
    assert_eq!(
        result["repositories"],
        json!([{ "id": "", "name": "acme-workspace", "source": "root", "submodule": false,
            "state": "ready", "currentBranch": "main", "hidden": false,
            "location": folder(&host.at("acme-workspace")) }])
    );
}

#[test]
fn a_folder_inside_a_larger_repository_stays_single() {
    let host = Host::new();
    make_repository(host.dir.path());
    let result = host.list();
    assert_eq!(result["layout"], "single");
    assert_eq!(column(&result, "currentBranch"), ["main"]);
}

#[test]
fn layout_a_lists_the_root_and_its_submodules() {
    let host = Host::new();
    make_repository(&host.at("acme-workspace"));
    make_repository(&host.at("acme-workspace/api"));
    std::fs::write(
        host.at("acme-workspace/.gitmodules"),
        "[submodule \"api\"]\n\tpath = api\n[submodule \"web-app\"]\n\tpath = web-app\n",
    )
    .unwrap();
    let result = host.list();
    assert_eq!(result["layout"], "superproject");
    assert_eq!(column(&result, "id"), ["", "api", "web-app"]);
    assert_eq!(column(&result, "state"), ["ready", "ready", "missing"]);
    assert_eq!(result["repositories"][1]["submodule"], true);

    for id in ["api", "web-app"] {
        host.update(id, json!({ "hidden": true })).unwrap();
    }
    assert_eq!(host.list()["layout"], "single", "hidden ones do not count");
}

#[test]
fn layout_b_lists_repositories_of_a_plain_folder_with_distinct_names() {
    let host = Host::new();
    for name in ["a/api", "b/api", "web-app"] {
        make_repository(&host.at("acme-workspace").join(name));
    }
    let result = host.list();
    assert_eq!(result["layout"], "folder");
    assert_eq!(column(&result, "name"), ["a/api", "b/api", "web-app"]);
}

#[test]
fn layout_d_joins_added_folders_and_refuses_covered_ones() {
    let host = Host::new();
    let (_, notices) = host.events.subscribe_v3(true);
    for name in ["api", "web-app"] {
        make_repository(&host.at(name));
        host.add(name).unwrap();
    }
    assert!(notices.try_recv().is_ok(), "clients are told");
    let result = host.list();
    assert_eq!(result["layout"], "separate");
    assert_eq!(column(&result, "name"), ["api", "web-app"]);
    assert_eq!(column(&result, "source"), ["added", "added"]);

    let refused = |path: &str| {
        let error = host.add(path).unwrap_err();
        (error.status, error.code)
    };
    assert_eq!(refused("api"), (409, "repository_already_added".into()));
    assert_eq!(refused("gone"), (400, "repository_path_missing".into()));
    std::fs::create_dir(host.at("api/src")).unwrap();
    assert_eq!(refused("api/src"), (400, "not_a_repository".into()));
    assert_eq!(
        refused("api/../api"),
        (400, "invalid_repository_path".into())
    );
    let relative = host.run("addProjectRepository", json!({ "path": "api" }));
    assert_eq!(relative.unwrap_err().code, "invalid_repository_path");
    make_repository(&host.at("acme-workspace/inner"));
    assert_eq!(
        refused("acme-workspace/inner"),
        (409, "repository_already_added".into())
    );

    let id = column(&host.list(), "id")[1].to_owned();
    std::fs::remove_dir_all(host.at("web-app")).unwrap();
    std::fs::remove_dir_all(host.at("api")).unwrap();
    assert!(column(&host.list(), "state").contains(&"missing"));
    let left = host
        .run("removeProjectRepository", json!({ "repositoryId": id }))
        .unwrap();
    assert_eq!(left["repositories"].as_array().unwrap().len(), 2);
    let again = host.run("removeProjectRepository", json!({ "repositoryId": id }));
    assert_eq!(again.unwrap_err().status, 404);
    let found = host.run(
        "removeProjectRepository",
        json!({ "repositoryId": "inner" }),
    );
    assert_eq!(found.unwrap_err().status, 400);
}

#[cfg(unix)]
#[test]
fn a_linked_folder_counts_once_it_is_added_and_only_once() {
    let host = Host::new();
    make_repository(&host.at("api"));
    std::os::unix::fs::symlink(host.at("api"), host.at("acme-workspace/linked")).unwrap();
    assert_eq!(host.list()["repositories"], json!([]));
    host.add("acme-workspace/linked").unwrap();
    assert_eq!(host.add("api").unwrap_err().status, 409);
}

#[test]
fn settings_survive_a_folder_that_comes_back_and_are_checked() {
    let host = Host::new();
    let api = host.at("acme-workspace/api");
    make_repository(&api);
    let result = host
        .update(
            "api",
            json!({ "description": "HTTP API", "baseBranch": "main", "setupScript": "make" }),
        )
        .unwrap();
    assert_eq!(result["repositories"][0]["setupScript"], "make");

    std::fs::remove_dir_all(&api).unwrap();
    let refreshed = host.run("listProjectRepositories", json!({ "refresh": true }));
    assert_eq!(refreshed.unwrap()["repositories"], json!([]));
    assert_eq!(
        host.update("api", json!({ "hidden": true }))
            .unwrap_err()
            .status,
        404
    );
    make_repository(&api);
    let back = host.run("listProjectRepositories", json!({ "refresh": true }));
    assert_eq!(back.unwrap()["repositories"][0]["description"], "HTTP API");

    let blank = host.update("api", json!({ "description": " " })).unwrap();
    assert!(blank["repositories"][0].get("description").is_none());
    for bad in [
        json!({}),
        json!({ "baseBranch": "--upload-pack=x" }),
        json!({ "environment": { "A": "1" } }),
        json!({ "location": {} }),
        json!({ "hidden": null }),
    ] {
        assert_eq!(
            host.update("api", bad.clone()).unwrap_err().status,
            400,
            "{bad}"
        );
    }
}

#[test]
fn the_root_cannot_be_hidden_and_the_selection_drops_unknown_ids() {
    let host = Host::new();
    make_repository(&host.at("acme-workspace"));
    assert_eq!(
        host.update("", json!({ "hidden": true }))
            .unwrap_err()
            .status,
        400
    );
    assert!(host.list().get("lastSelection").is_none());
    host.db
        .set_project_repository_selection("p", &["".into()])
        .unwrap();
    assert_eq!(host.list()["lastSelection"], json!([""]));
    // Without the repository that is gone this is no choice of the root alone.
    for gone in [
        vec!["".to_owned(), "gone".to_owned()],
        vec!["gone".to_owned()],
    ] {
        host.db
            .set_project_repository_selection("p", &gone)
            .unwrap();
        assert!(host.list().get("lastSelection").is_none(), "{gone:?}");
    }
}

#[test]
fn own_paths_must_belong_to_the_system_of_the_project() {
    let wsl = parse_location(&json!({ "kind": "wsl", "distro": "Ubuntu",
        "linuxPath": "/work", "uncPath": r"\\wsl.localhost\Ubuntu\work" }))
    .unwrap();
    assert_eq!(own_path(&wsl, "/home/api/").unwrap(), "/home/api");
    assert_eq!(
        own_path(&wsl, r"\\wsl.localhost\ubuntu\home\api").unwrap(),
        "/home/api"
    );
    assert!(own_path(&wsl, r"\\wsl.localhost\Debian\home\api").is_err());
    assert!(own_path(&wsl, r"C:\api").is_err());
    let windows = parse_location(&json!({ "kind": "windows", "path": r"C:\work" })).unwrap();
    assert_eq!(own_path(&windows, r"D:\api\").unwrap(), r"D:\api");
    for bad in [r"\\wsl.localhost\Ubuntu\api", "api", r"C:\a\..\b", "C:\\"] {
        assert!(own_path(&windows, bad).is_err(), "{bad}");
    }
}

#[test]
fn an_unknown_project_is_not_found() {
    let host = Host::new();
    let error = host.repositories.list("nope", false).unwrap_err();
    assert_eq!(error.status, 404);
}
