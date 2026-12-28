#![allow(clippy::unwrap_used)]

use std::path::{Path, PathBuf};
use std::time::Instant;

use super::super::tests::{folder, git as run_git, seed_project};
use super::*;

const SAVED_AT: &str = "2026-01-01T00:00:00.000Z";

struct Host {
    db: Arc<EmbeddedDb>,
    set: CheckpointSet,
    // Dropped last: Windows cannot delete a folder with open files in it.
    dir: tempfile::TempDir,
}

pub(crate) fn output(folder: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .args(args)
        .current_dir(folder)
        .output()
        .unwrap();
    assert!(output.status.success(), "{args:?} {output:?}");
    String::from_utf8(output.stdout).unwrap()
}

pub(crate) fn write(path: impl AsRef<Path>, text: &str) {
    std::fs::create_dir_all(path.as_ref().parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

pub(crate) fn read(path: impl AsRef<Path>) -> String {
    std::fs::read_to_string(path).unwrap()
}

pub(crate) fn commit_all(folder: &Path) {
    run_git(folder, &["add", "-A"]);
    run_git(folder, &["commit", "--quiet", "-m", "work"]);
}

/// A repository with one commit that holds `file`.
pub(crate) fn repository(folder: &Path) {
    std::fs::create_dir_all(folder).unwrap();
    run_git(folder, &["init", "--quiet", "-b", "main"]);
    // Keeps checked out text the same on Windows.
    run_git(folder, &["config", "core.autocrlf", "false"]);
    write(folder.join("file"), "committed");
    commit_all(folder);
}

fn refs(folder: &Path) -> Vec<String> {
    output(
        folder,
        &["for-each-ref", "--format=%(refname)", "refs/poracode"],
    )
    .lines()
    .map(str::to_owned)
    .collect()
}

/// Everything a restore could change in a repository.
fn state(folder: &Path) -> (String, String, String, String) {
    let text = |name: &str| std::fs::read_to_string(folder.join(name)).unwrap_or_default();
    (
        output(folder, &["rev-parse", "HEAD"]),
        output(folder, &["status", "--porcelain=v2"]),
        text("file"),
        text("new"),
    )
}

impl Host {
    fn new(repositories: &[&str]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("acme-workspace");
        std::fs::create_dir(&project).unwrap();
        for path in repositories {
            repository(&project.join(path));
        }
        Self::open(dir)
    }

    fn open(dir: tempfile::TempDir) -> Self {
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
        seed_project(&db, "p", &dir.path().join("acme-workspace"));
        let set = Self::start(&db, dir.path());
        let host = Self { dir, db, set };
        host.thread("t");
        host
    }

    fn start(db: &Arc<EmbeddedDb>, data: &Path) -> CheckpointSet {
        let events = Arc::new(EventBus::new());
        let git = GitWorkspaceService::new(data.join("data"), Arc::clone(&events), |_| Ok(()));
        CheckpointSet::new(
            Arc::clone(db),
            Arc::new(Repositories::new(Arc::clone(db), events)),
            Arc::new(git),
        )
    }

    fn thread(&self, id: &str) {
        let thread = json!({ "id": id, "projectId": "p", "title": "Thread",
            "agentKind": "codex", "config": {}, "status": "inactive", "attention": "none",
            "createdAt": SAVED_AT, "updatedAt": SAVED_AT });
        self.db
            .execute_op(
                "upsert_thread",
                &json!({ "thread": thread, "sortOrder": 0 }),
            )
            .unwrap();
    }

    fn at(&self, path: &str) -> PathBuf {
        let project = self.dir.path().join("acme-workspace");
        if path.is_empty() {
            return project;
        }
        project.join(path)
    }

    /// As the host does it: several repositories here, one in the engine.
    fn call(&self, method: &str, mut payload: Value) -> Outcome<Value> {
        payload["threadId"] = json!("t");
        payload["projectLocation"] = folder(&self.at(""));
        self.set.run(method, &payload).unwrap_or_else(|| {
            self.set
                .git
                .dispatch(method, &payload)
                .map_err(|error| git_failed("engine", "failed", error))
        })
    }

    fn create(&self, item: &str) -> Value {
        self.call("createFileCheckpoint", json!({ "checkpointItemId": item }))
            .unwrap()
    }

    fn finalize(&self, item: &str, base: &str) -> Value {
        let payload = json!({ "checkpointItemId": item, "baseCheckpointItemId": base });
        self.call("finalizeFileCheckpoint", payload).unwrap()
    }

    fn restore(&self, item: &str) -> Outcome<Value> {
        self.call("restoreFileCheckpoint", json!({ "checkpointItemId": item }))
    }

    fn rows(&self, item: &str) -> Vec<CheckpointRepositoryRow> {
        self.db.checkpoint_repositories("t", Some(item)).unwrap()
    }

    fn clean_up(&self) {
        clean_up(&self.db, &AtomicBool::new(false)).unwrap();
    }
}

fn changed(turn: &Value) -> Vec<(String, String)> {
    let mut files: Vec<_> = turn["changedFiles"]
        .as_array()
        .unwrap()
        .iter()
        .map(|file| {
            let id = file["repositoryId"].as_str().unwrap_or_default();
            (id.to_owned(), file["path"].as_str().unwrap().to_owned())
        })
        .collect();
    files.sort();
    files
}

/// The repositories a rewind to the checkpoint puts back.
fn saved(checkpoint: &Value) -> Vec<&str> {
    let ids = checkpoint["repositoryIds"].as_array().unwrap();
    let mut ids: Vec<_> = ids.iter().map(|id| id.as_str().unwrap()).collect();
    ids.sort_unstable();
    ids
}

fn checkpoint<'v>(listed: &'v Value, item: &str) -> &'v Value {
    let mut all = listed["checkpoints"].as_array().unwrap().iter();
    all.find(|entry| entry["checkpointItemId"] == item).unwrap()
}

fn pair(repository: &str, path: &str) -> (String, String) {
    (repository.to_owned(), path.to_owned())
}

#[test]
fn a_plain_folder_goes_back_in_every_repository() {
    let host = Host::new(&["api", "web-app"]);
    write(host.at("web-app/file"), "edited before");
    write(host.at("web-app/new"), "untracked before");
    host.create("one");
    let rows = host.rows("one");
    assert_eq!(rows.len(), 2);
    assert!(rows[0].snapshot_ref.is_none(), "a clean one records HEAD");
    assert!(rows[0].head_commit.is_some());
    assert!(refs(&host.at("api")).is_empty());
    assert_eq!(refs(&host.at("web-app")), [checkpoint_ref_name("t", "one")]);
    let before = [state(&host.at("api")), state(&host.at("web-app"))];

    write(host.at("api/file"), "edited later");
    write(host.at("api/new"), "added later");
    write(host.at("web-app/file"), "edited later");
    std::fs::remove_file(host.at("web-app/new")).unwrap();
    let turn = host.finalize("two", "one")["checkpoint"].clone();
    let expected = [
        pair("api", "file"),
        pair("api", "new"),
        pair("web-app", "file"),
        pair("web-app", "new"),
    ];
    assert_eq!(changed(&turn), expected);
    let listed = host.call("listFileCheckpoints", json!({})).unwrap();
    assert_eq!(listed["checkpoints"].as_array().unwrap().len(), 2);
    assert_eq!(listed["turns"], json!([turn]));

    host.restore("one").unwrap();
    let after = [state(&host.at("api")), state(&host.at("web-app"))];
    assert_eq!(after, before);
    assert!(
        refs(&host.at("api"))
            .iter()
            .all(|name| !name.contains("rewind"))
    );
    host.restore("two").unwrap();
    assert_eq!(read(host.at("api/new")), "added later");
    assert!(!host.at("web-app/new").exists());
}

#[test]
fn a_repository_goes_back_to_the_files_of_its_old_commit_and_keeps_its_branch() {
    let host = Host::new(&["api", "web-app"]);
    host.create("one");
    write(host.at("api/file"), "committed later");
    commit_all(&host.at("api"));
    let head = output(&host.at("api"), &["rev-parse", "HEAD"]);
    host.restore("one").unwrap();
    assert_eq!(read(host.at("api/file")), "committed");
    assert_eq!(output(&host.at("api"), &["rev-parse", "HEAD"]), head);
}

/// A superproject with the submodule `api` and the ordinary clone `tools`.
fn superproject() -> Host {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source");
    let project = dir.path().join("acme-workspace");
    repository(&source);
    repository(&project);
    let add = [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "--quiet",
    ];
    run_git(
        &project,
        &[&add[..], &[source.to_str().unwrap(), "api"]].concat(),
    );
    commit_all(&project);
    repository(&project.join("tools"));
    Host::open(dir)
}

#[test]
fn a_superproject_never_records_or_removes_what_is_inside() {
    let host = superproject();
    // A repository without a commit makes `git add` fail when it is not left out.
    std::fs::create_dir(host.at("unborn")).unwrap();
    run_git(&host.at("unborn"), &["init", "--quiet"]);
    write(host.at("unborn/draft"), "draft");
    write(host.at("file"), "edited before");
    write(host.at("tools/file"), "edited before");
    host.create("one");
    let tree = output(
        &host.at(""),
        &["ls-tree", "--name-only", &checkpoint_ref_name("t", "one")],
    );
    assert!(tree.lines().any(|name| name == "api"));
    assert!(tree.lines().all(|name| name != "tools" && name != "unborn"));

    write(host.at("file"), "edited later");
    write(host.at("new"), "added later");
    write(host.at("api/file"), "edited later");
    write(host.at("api/new"), "added later");
    commit_all(&host.at("api"));
    write(host.at("tools/file"), "edited later");
    write(host.at("unborn/draft"), "edited later");
    // Joined after the checkpoint, so it stays as it is.
    repository(&host.at("web-app"));
    write(host.at("web-app/file"), "edited later");
    let api = output(&host.at("api"), &["rev-parse", "HEAD"]);
    host.set.repositories.list("p", true).unwrap();

    let turn = host.finalize("two", "one")["checkpoint"].clone();
    let expected = [
        pair("", "api"),
        pair("", "file"),
        pair("", "new"),
        pair("api", "file"),
        pair("api", "new"),
        pair("tools", "file"),
        pair("unborn", "draft"),
    ];
    assert_eq!(changed(&turn), expected);
    assert_eq!(saved(&turn), ["", "api", "tools", "unborn", "web-app"]);
    let listed = host.call("listFileCheckpoints", json!({})).unwrap();
    assert_eq!(saved(&listed["turns"][0]), saved(&turn));
    let one = checkpoint(&listed, "one");
    assert_eq!(saved(one), ["", "api", "tools", "unborn"]);

    host.restore("one").unwrap();
    assert_eq!(read(host.at("file")), "edited before");
    assert!(!host.at("new").exists());
    assert_eq!(read(host.at("api/file")), "committed");
    assert!(!host.at("api/new").exists());
    assert_eq!(output(&host.at("api"), &["rev-parse", "HEAD"]), api);
    assert_eq!(read(host.at("tools/file")), "edited before");
    assert_eq!(read(host.at("unborn/draft")), "draft");
    assert_eq!(read(host.at("web-app/file")), "edited later");
}

#[test]
fn a_repository_that_is_not_ready_refuses_the_whole_restore() {
    let host = Host::new(&["api", "web-app"]);
    write(host.at("api/file"), "edited before");
    host.create("one");
    write(host.at("api/file"), "edited later");
    let web = host.at("web-app");
    run_git(&web, &["checkout", "--quiet", "-b", "other"]);
    write(web.join("file"), "theirs");
    commit_all(&web);
    run_git(&web, &["checkout", "--quiet", "main"]);
    write(web.join("file"), "ours");
    commit_all(&web);
    let merge = std::process::Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
        .args(["merge", "other"])
        .current_dir(&web)
        .output()
        .unwrap();
    assert!(!merge.status.success());
    let before = [state(&host.at("api")), state(&web)];

    let folder = folder(&host.at(""));
    let refusals = [
        host.restore("one").unwrap_err(),
        host.set.check_restore("t", "one", &folder).unwrap_err(),
    ];
    for error in refusals {
        assert_eq!((error.status, error.code.as_str()), (409, BLOCKED));
        assert!(error.message.contains("web-app"), "{}", error.message);
    }
    assert_eq!([state(&host.at("api")), state(&web)], before);
    assert!(
        refs(&host.at("api"))
            .iter()
            .all(|name| !name.contains("rewind"))
    );

    run_git(&web, &["merge", "--abort"]);
    host.set.check_restore("t", "one", &folder).unwrap();
    std::fs::rename(&web, host.at("moved")).unwrap();
    let error = host.restore("one").unwrap_err();
    assert_eq!(error.code, BLOCKED, "{}", error.message);
}

#[test]
fn a_missing_snapshot_refuses_the_restore() {
    let host = Host::new(&["api", "web-app"]);
    write(host.at("api/file"), "edited before");
    host.create("one");
    let saved = checkpoint_ref_name("t", "one");
    run_git(&host.at("api"), &["update-ref", "-d", &saved]);
    write(host.at("web-app/file"), "edited later");
    assert_eq!(host.restore("one").unwrap_err().code, BLOCKED);
    assert_eq!(read(host.at("web-app/file")), "edited later");
}

#[test]
fn a_failure_in_one_repository_puts_the_others_back() {
    let host = Host::new(&["api", "web-app"]);
    write(host.at("web-app/file"), "edited before");
    host.create("one");
    commit_all(&host.at("web-app"));
    write(host.at("web-app/file"), "committed later");
    commit_all(&host.at("web-app"));
    let api = host.at("api");
    write(api.join("file"), "staged later");
    run_git(&api, &["add", "file"]);
    write(api.join("file"), "edited later");
    write(api.join("new"), "added later");
    let before = [state(&api), state(&host.at("web-app"))];
    // Reading works with a locked index, writing does not.
    write(host.at("web-app/.git/index.lock"), "");

    let error = host.restore("one").unwrap_err();
    assert_eq!(error.code, "checkpoint_repository_restore_failed");
    assert!(
        error.message.starts_with("Nothing was restored."),
        "{}",
        error.message
    );
    std::fs::remove_file(host.at("web-app/.git/index.lock")).unwrap();
    assert_eq!([state(&api), state(&host.at("web-app"))], before);
    assert!(
        host.db
            .unsettled_checkpoint_repositories()
            .unwrap()
            .is_empty()
    );
    assert!(refs(&api).iter().all(|name| !name.contains("rewind")));
    host.restore("one").unwrap();
    assert_eq!(read(host.at("web-app/file")), "edited before");
}

#[test]
fn a_stopped_restore_is_undone_at_startup_from_every_phase() {
    let host = Host::new(&["api", "web-app"]);
    host.create("one");
    for name in ["api", "web-app"] {
        write(host.at(name).join("file"), "edited later");
        write(host.at(name).join("new"), "added later");
    }
    let states = || [state(&host.at("api")), state(&host.at("web-app"))];
    let before = states();
    // How far each repository got: 0 saved, 1 half way, 2 finished.
    let stops = [
        ("prepared", 0, "prepared", 0),
        ("restoring", 0, "prepared", 0),
        ("restoring", 1, "prepared", 0),
        ("restored", 2, "restoring", 1),
        ("restored", 2, "restored", 2),
        ("rolling_back", 1, "restored", 2),
        ("rolling_back", 0, "rolling_back", 1),
    ];
    for stop in stops {
        let checkouts = host.set.repositories.checkouts("p", None).unwrap();
        let steps = host.set.plan("t", "one", &checkouts).unwrap().unwrap();
        let mut rows = host.set.save_before(&steps).unwrap();
        for ((row, step), (phase, progress)) in rows
            .iter_mut()
            .zip(&steps)
            .zip([(stop.0, stop.1), (stop.2, stop.3)])
        {
            match progress {
                1 => drop(git(&step.location, &["clean", "-fd"]).unwrap()),
                2 => host
                    .set
                    .git
                    .restore_files(&step.location, &step.target)
                    .unwrap(),
                _ => {}
            }
            host.set.set_phase(row, phase).unwrap();
        }
        let restarted = Host::start(&host.db, host.dir.path());
        restarted.recover();
        restarted.stop();
        assert_eq!(states(), before, "{stop:?}");
        assert!(
            host.db
                .unsettled_checkpoint_repositories()
                .unwrap()
                .is_empty()
        );
        assert!(refs(&host.at("api")).is_empty());
    }
    // The journal can run the step again, once and completely.
    host.restore("one").unwrap();
    assert_eq!(read(host.at("api/file")), "committed");
    assert!(!host.at("web-app/new").exists());
}

#[test]
fn edits_made_after_a_stopped_restore_are_kept() {
    let host = Host::new(&["api", "web-app"]);
    host.create("one");
    for name in ["api", "web-app"] {
        write(host.at(name).join("file"), "edited later");
    }
    let checkouts = host.set.repositories.checkouts("p", None).unwrap();
    let steps = host.set.plan("t", "one", &checkouts).unwrap().unwrap();
    let mut rows = host.set.save_before(&steps).unwrap();
    for (row, step) in rows.iter_mut().zip(&steps) {
        host.set
            .git
            .restore_files(&step.location, &step.target)
            .unwrap();
        host.set.set_phase(row, "restored").unwrap();
    }
    // The host stopped here. Much later the user works on in one repository.
    write(host.at("api/file"), "the user's later edit");
    write(host.at("api/new"), "the user's later file");

    let restarted = Host::start(&host.db, host.dir.path());
    restarted.recover();
    restarted.stop();
    assert_eq!(read(host.at("api/file")), "edited later");
    let kept = refs(&host.at("api"));
    let [kept] = kept.as_slice() else {
        unreachable!("{kept:?}");
    };
    assert!(kept.starts_with("refs/poracode/kept/"), "{kept}");
    let show = |path: &str| output(&host.at("api"), &["show", &format!("{kept}:{path}")]);
    assert_eq!(show("file"), "the user's later edit");
    assert_eq!(show("new"), "the user's later file");
    assert!(refs(&host.at("web-app")).is_empty(), "nothing to keep");
}

#[test]
fn a_stopped_restore_is_undone_around_repositories_that_did_not_change() {
    let host = superproject();
    // `git add` fails on this one when it is not left out.
    std::fs::create_dir(host.at("unborn")).unwrap();
    run_git(&host.at("unborn"), &["init", "--quiet"]);
    host.create("one");
    write(host.at("file"), "edited later");
    let checkouts = host.set.repositories.checkouts("p", None).unwrap();
    let steps = host.set.plan("t", "one", &checkouts).unwrap().unwrap();
    assert_eq!(steps.len(), 1, "only the root changed");
    let mut rows = host.set.save_before(&steps).unwrap();
    host.set
        .git
        .restore_files(&steps[0].location, &steps[0].target)
        .unwrap();
    host.set.set_phase(&mut rows[0], "restored").unwrap();

    let restarted = Host::start(&host.db, host.dir.path());
    restarted.recover();
    restarted.stop();
    assert_eq!(read(host.at("file")), "edited later");
    assert!(
        host.db
            .unsettled_checkpoint_repositories()
            .unwrap()
            .is_empty()
    );
    assert!(refs(&host.at("")).is_empty(), "nothing to keep");
}

#[test]
fn checkpoints_from_before_the_other_repositories_still_work() {
    let host = Host::new(&[""]);
    write(host.at("file"), "edited before");
    host.create("one");
    assert!(host.rows("one").is_empty(), "one repository has no rows");
    write(host.at("file"), "edited later");
    host.finalize("two", "one");
    // An older host recorded a nested repository as a commit.
    repository(&host.at("api"));
    write(host.at("api/file"), "edited before");
    host.set
        .git
        .write_snapshot(
            &parse_location(&folder(&host.at(""))).unwrap(),
            &checkpoint_ref_name("t", "old"),
            &format!(
                "x\n\n{}\n",
                json!({ "threadId": "t", "checkpointItemId": "old", "capturedAt": SAVED_AT })
            ),
            &[],
        )
        .unwrap();
    host.set.repositories.list("p", true).unwrap();
    host.create("three");
    assert_eq!(host.rows("three").len(), 2);
    let listed = host.call("listFileCheckpoints", json!({})).unwrap();
    let ids: Vec<_> = listed["checkpoints"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["checkpointItemId"].as_str().unwrap())
        .collect();
    assert_eq!(ids.len(), 4, "{ids:?}");
    assert_eq!(listed["turns"].as_array().unwrap().len(), 1);
    assert_eq!(saved(&listed["turns"][0]), [""]);
    assert_eq!(saved(checkpoint(&listed, "one")), [""]);
    assert_eq!(saved(checkpoint(&listed, "three")), ["", "api"]);
    let turn = host.finalize("four", "one")["checkpoint"].clone();
    assert_eq!(changed(&turn), [pair("", "file")]);
    assert_eq!(saved(&turn), ["", "api"]);

    host.restore("one").unwrap();
    assert_eq!(read(host.at("file")), "edited before");
    host.restore("old").unwrap();
    assert_eq!(read(host.at("file")), "edited later");
    assert_eq!(read(host.at("api/file")), "edited before");
}

#[test]
fn a_turn_ends_with_rows_even_if_the_others_were_removed() {
    let host = Host::new(&["", "api"]);
    host.create("one");
    std::fs::remove_dir_all(host.at("api")).unwrap();
    host.set.repositories.list("p", true).unwrap();
    write(host.at("file"), "edited later");
    let turn = host.finalize("two", "one")["checkpoint"].clone();
    assert_eq!(changed(&turn), [pair("", "file")]);
}

#[test]
fn deleting_checkpoints_removes_their_refs_in_every_repository() {
    let host = Host::new(&["", "api", "web-app"]);
    host.thread("other");
    for name in ["", "api", "web-app"] {
        write(host.at(name).join("file"), "edited");
    }
    host.create("one");
    run_git(
        &host.at("api"),
        &["update-ref", "refs/poracode/keep", "HEAD"],
    );
    // A stopped restore leaves two more refs.
    let checkouts = host.set.repositories.checkouts("p", None).unwrap();
    write(host.at("api/file"), "edited later");
    let steps = host.set.plan("t", "one", &checkouts).unwrap().unwrap();
    host.set.save_before(&steps).unwrap();
    assert_eq!(refs(&host.at("api")).len(), 4);
    // One of the refs is gone already, and one repository too.
    let saved = checkpoint_ref_name("t", "one");
    run_git(&host.at(""), &["update-ref", "-d", &saved]);
    std::fs::remove_dir_all(host.at("web-app")).unwrap();

    host.db
        .execute_op("delete_thread", &json!({ "threadId": "t" }))
        .unwrap();
    host.clean_up();
    assert!(refs(&host.at("")).is_empty());
    assert_eq!(refs(&host.at("api")), ["refs/poracode/keep"]);
    assert!(host.db.checkpoint_ref_cleanup().unwrap().is_empty());
}

#[test]
fn submodule_refs_are_removed_after_the_checkout_is_gone() {
    let host = superproject();
    write(host.at("api/file"), "edited");
    host.create("one");
    let modules = host.at(".git/modules/api");
    assert_eq!(refs(&modules).len(), 1);
    std::fs::remove_dir_all(host.at("api")).unwrap();
    host.db
        .delete_checkpoint_repositories("t", Some("one"))
        .unwrap();
    host.clean_up();
    let list = [
        "--git-dir=.",
        "--work-tree=.",
        "for-each-ref",
        "refs/poracode",
    ];
    assert_eq!(output(&modules, &list), "");
}

#[test]
fn one_hundred_clean_repositories_write_nothing() {
    let names: Vec<String> = (0..100).map(|at| format!("service-{at}")).collect();
    let names: Vec<&str> = names.iter().map(String::as_str).collect();
    let mut report = Vec::new();
    for count in [1, 7, 100] {
        // One repository beside a plain folder still counts as several.
        let host = Host::new(&names[..count]);
        let started = Instant::now();
        let described = host.set.describe("p", &folder(&host.at("")), true).unwrap();
        let status = started.elapsed();
        assert_eq!(described["repositories"].as_array().unwrap().len(), count);
        let started = Instant::now();
        host.create("one");
        let capture = started.elapsed();
        assert_eq!(host.rows("one").len(), count);
        assert!(
            names[..count]
                .iter()
                .all(|name| refs(&host.at(name)).is_empty())
        );
        for name in &names[..count] {
            write(host.at(name).join("file"), "edited");
        }
        let started = Instant::now();
        host.create("two");
        let snapshots = started.elapsed();
        let started = Instant::now();
        host.restore("one").unwrap();
        let restore = started.elapsed();
        assert!(
            names[..count]
                .iter()
                .all(|name| read(host.at(name).join("file")) == "committed")
        );
        report.push(format!(
            "{count} repositories: status {status:?}, clean checkpoint {capture:?}, changed checkpoint {snapshots:?}, restore {restore:?}"
        ));
    }
    eprintln!("{}", report.join("\n"));
}
