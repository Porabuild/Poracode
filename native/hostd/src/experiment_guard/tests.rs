//! Ported from the deleted `src/host/remote/experimentOwnership.test.ts`.
#![allow(clippy::unwrap_used)]

use super::*;

const NOW: &str = "2026-01-01T00:00:00.000Z";

struct Host {
    db: EmbeddedDb,
    // Dropped last: Windows cannot delete a folder with open files in it.
    dir: tempfile::TempDir,
}

impl Host {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap();
        let host = Self { dir, db };
        for id in ["p", "other"] {
            let project = json!({
                "id": id, "name": id, "createdAt": NOW, "location": host.at(id),
            });
            host.op(
                "upsert_project",
                &json!({ "project": project, "sortOrder": 0 }),
            );
        }
        host.thread("a", "tree-a", "try/a");
        host.thread("free", "tree-free", "free");
        host.experiment(json!([{
            "threadId": "a", "worktreeBranch": "try/a", "worktreePath": host.path("tree-a"),
        }]));
        host
    }

    fn op(&self, name: &str, input: &Value) -> Value {
        self.db.execute_op(name, input).unwrap()
    }

    fn path(&self, name: &str) -> String {
        self.dir.path().join(name).to_string_lossy().into_owned()
    }

    fn at(&self, name: &str) -> Value {
        let kind = if cfg!(windows) { "windows" } else { "posix" };
        json!({ "kind": kind, "path": self.path(name) })
    }

    fn thread(&self, id: &str, tree: &str, branch: &str) {
        let thread = json!({
            "id": id, "projectId": "p", "title": id, "agentKind": "sample", "config": {},
            "status": "idle", "attention": "none", "createdAt": NOW, "updatedAt": NOW,
            "worktreePath": self.path(tree), "worktreeBranch": branch,
        });
        self.op(
            "upsert_thread",
            &json!({ "thread": thread, "sortOrder": 0 }),
        );
    }

    fn experiment(&self, candidates: Value) {
        self.store(&json!({ "version": 1, "state": { "experiments": {
            "e": { "id": "e", "projectId": "p", "candidates": candidates },
        } } }));
    }

    fn store(&self, document: &Value) {
        rusqlite::Connection::open(self.dir.path().join("state.sqlite"))
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO app_state(key,value) VALUES ('poracode-experiments-v1',?)",
                [document.to_string()],
            )
            .unwrap();
    }

    fn check(&self, procedure: &str, extra: Value) -> Result<(), String> {
        let mut payload = json!({ "projectLocation": self.at("p") });
        for (key, value) in extra.as_object().unwrap() {
            payload[key] = value.clone();
        }
        check_procedure(&self.db, procedure, &payload).map_err(|error| error.code)
    }
}

fn owned() -> Result<(), String> {
    Err("experiment_owned".to_owned())
}

#[test]
fn only_candidate_threads_are_refused() {
    let host = Host::new();
    assert!(refuse_candidates(&host.db, ["free"]).is_ok());
    let error = refuse_candidates(&host.db, ["free", "a"]).unwrap_err();
    assert_eq!(
        (error.status, error.code.as_str()),
        (409, "experiment_owned")
    );
}

#[test]
fn a_group_change_may_not_cross_an_experiment() {
    let host = Host::new();
    let read = || Experiments::read(&host.db, Some("free")).unwrap();
    assert!(read().check_group_change(Some("team")).is_ok());
    assert!(read().check_group_change(Some("e")).is_err());
    let connection = rusqlite::Connection::open(host.dir.path().join("state.sqlite")).unwrap();
    connection
        .execute("UPDATE threads SET group_id='e' WHERE id='free'", [])
        .unwrap();
    assert!(read().check_group_change(None).is_err());
    assert!(read().check_group_change(Some("e")).is_ok());
}

#[test]
fn file_and_git_writes_in_a_candidate_checkout_are_refused() {
    let host = Host::new();
    let tree = |name| json!({ "worktreeLocation": host.at(name) });
    for procedure in ["gitCommit", "gitRevertAll", "writeProjectFile", "gitPush"] {
        assert_eq!(
            host.check(procedure, tree("tree-a")),
            owned(),
            "{procedure}"
        );
        assert_eq!(
            host.check(procedure, tree("tree-free")),
            Ok(()),
            "{procedure}"
        );
        assert_eq!(host.check(procedure, json!({})), Ok(()), "{procedure}");
        let direct = json!({ "projectLocation": host.at("tree-a") });
        assert_eq!(host.check(procedure, direct), owned(), "{procedure}");
    }
    assert_eq!(host.check("gitProjectSnapshot", tree("tree-a")), Ok(()));
}

#[test]
fn an_alias_of_a_candidate_folder_is_the_same_place() {
    let host = Host::new();
    let alias = format!("{}/x/../tree-a/", host.dir.path().to_string_lossy());
    let mut location = host.at("tree-a");
    location["path"] = json!(alias);
    let payload = json!({ "worktreeLocation": location });
    assert_eq!(host.check("gitCommit", payload), owned());
}

#[test]
fn branches_and_worktrees_of_a_candidate_cannot_be_removed() {
    let host = Host::new();
    let removal = |name: &str| json!({ "path": host.path(name) });
    assert_eq!(host.check("gitRemoveWorktree", removal("tree-a")), owned());
    assert_eq!(
        host.check("gitRemoveWorktree", removal("tree-free")),
        Ok(())
    );
    for procedure in ["gitDeleteBranch", "gitSwitchBranch"] {
        assert_eq!(host.check(procedure, json!({ "branch": "try/a" })), owned());
        assert_eq!(host.check(procedure, json!({ "branch": "free" })), Ok(()));
    }
    let take = json!({
        "projectLocation": host.at("tree-free"), "branch": "try/a", "detachOtherWorktree": true,
    });
    assert_eq!(host.check("gitSwitchBranch", take), owned());
    let merge = |branch: &str| json!({ "worktreeBranch": branch });
    assert_eq!(host.check("gitMergeToSource", merge("try/a")), owned());
    assert_eq!(host.check("gitMergeToSource", merge("free")), Ok(()));
    assert_eq!(host.check("gitPruneWorktrees", json!({})), owned());
    let elsewhere = json!({ "projectLocation": host.at("other"), "branch": "try/a" });
    assert_eq!(host.check("gitDeleteBranch", elsewhere), Ok(()));
}

#[test]
fn a_candidate_without_a_known_folder_blocks_changes_it_could_be_hit_by() {
    let host = Host::new();
    host.experiment(json!([{ "threadId": "new", "worktreeBranch": "try/new" }]));
    let tree = json!({ "worktreeLocation": host.at("tree-free") });
    assert_eq!(host.check("gitCommit", tree), owned());
    let path = json!({ "path": host.path("tree-free") });
    assert_eq!(host.check("gitRemoveWorktree", path), owned());
}

#[test]
fn a_moved_candidate_keeps_its_old_and_new_folder() {
    let host = Host::new();
    host.thread("a", "tree-moved", "try/a");
    for name in ["tree-a", "tree-moved"] {
        let tree = json!({ "worktreeLocation": host.at(name) });
        assert_eq!(host.check("gitCommit", tree), owned(), "{name}");
    }
}

#[test]
fn a_removed_candidate_checkout_is_released() {
    let host = Host::new();
    host.experiment(json!([{
        "threadId": "a", "worktreeBranch": "try/a", "worktreePath": host.path("tree-a"),
        "worktreeState": "removed",
    }]));
    let tree = json!({ "worktreeLocation": host.at("tree-a") });
    assert_eq!(host.check("gitCommit", tree), Ok(()));
}

#[test]
fn checkpoint_changes_to_a_candidate_thread_are_refused() {
    let host = Host::new();
    let thread = |id: &str| json!({ "threadId": id });
    assert_eq!(
        host.check("rollbackThreadConversation", thread("a")),
        owned()
    );
    assert_eq!(
        host.check("rollbackThreadConversation", thread("free")),
        Ok(())
    );
}

#[test]
fn unreadable_ownership_refuses_every_guarded_change() {
    let host = Host::new();
    for document in [
        json!({ "version": 2, "state": { "experiments": {} } }),
        json!({ "version": 1, "state": { "experiments": { "e": { "id": "x" } } } }),
    ] {
        host.store(&document);
        let error = refuse_candidates(&host.db, ["free"]).unwrap_err();
        assert_eq!(
            (error.status, error.code.as_str()),
            (503, "experiment_state_unavailable")
        );
        assert!(host.check("gitCommit", json!({})).is_err());
    }
}

#[test]
fn worktrees_are_only_prepared_for_a_current_experiment() {
    let host = Host::new();
    let candidate = json!({
        "threadId": "a", "worktreeBranch": "try/a", "worktreeOwnerToken": "e:a",
    });
    host.experiment(json!([candidate]));
    let request = |branch: &str| json!({ "candidates": [{ "threadId": "a", "ownerToken": "e:a", "branch": branch }] });
    let check = |request: Value| check_preparation(&host.db, &request).is_ok();
    assert!(check(request("try/a")));
    assert!(!check(request("other")));
    assert!(!check(json!({ "candidates": [] })));

    let mut removed = candidate;
    removed["worktreeState"] = json!("removed");
    host.experiment(json!([removed]));
    assert!(!check(request("try/a")));
}
