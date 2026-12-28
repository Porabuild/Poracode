//! Ported from the deleted `threadCommands*.test.ts`, `threadSwitch.test.ts`
//! and `hostWorktreeLifecycle.test.ts` in `src/host`.
#![allow(clippy::unwrap_used)]

use std::cell::{Cell, RefCell};

use super::*;
use crate::repositories::worktree_set::ConfirmedWork;

const NOW: &str = "2026-01-01T00:00:00.000Z";

struct Host {
    dir: tempfile::TempDir,
    db: EmbeddedDb,
    events: EventBus,
    calls: RefCell<Vec<(String, Value)>>,
    trees: RefCell<Vec<Value>>,
    scripts: RefCell<Vec<(Value, String)>>,
}

impl Host {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap();
        let host = Self {
            dir,
            db,
            events: EventBus::new(),
            calls: RefCell::default(),
            trees: RefCell::default(),
            scripts: RefCell::default(),
        };
        host.project(json!({}));
        host.tree("root", "main", true);
        host
    }

    fn project(&self, extra: Value) {
        let kind = if cfg!(windows) { "windows" } else { "posix" };
        let project = merged(
            json!({
                "id": "p", "name": "P", "createdAt": NOW,
                "location": { "kind": kind, "path": self.path("root") },
            }),
            extra,
        );
        self.op(
            "upsert_project",
            &json!({ "project": project, "sortOrder": 0 }),
        );
    }

    fn thread(&self, id: &str, extra: Value) {
        let thread = merged(
            json!({
                "id": id, "projectId": "p", "title": id, "agentKind": "sample", "config": {},
                "status": "idle", "attention": "none", "createdAt": NOW, "updatedAt": NOW,
            }),
            extra,
        );
        self.op(
            "upsert_thread",
            &json!({ "thread": thread, "sortOrder": 0 }),
        );
    }

    fn in_tree(&self, id: &str, tree: &str, branch: &str) {
        let link = json!({ "worktreePath": self.path(tree), "worktreeBranch": branch });
        self.thread(id, link);
    }

    fn tree(&self, name: &str, branch: &str, main: bool) {
        let tree = json!({ "path": self.path(name), "branch": branch, "isMain": main });
        self.trees.borrow_mut().push(tree);
    }

    fn path(&self, name: &str) -> String {
        self.dir.path().join(name).to_string_lossy().into_owned()
    }

    fn op(&self, name: &str, input: &Value) -> Value {
        self.db.execute_op(name, input).unwrap()
    }

    fn row(&self, id: &str) -> Value {
        self.op("read_thread", &json!({ "id": id }))
    }

    fn sql(&self, statement: &str) {
        rusqlite::Connection::open(self.dir.path().join("state.sqlite"))
            .unwrap()
            .execute_batch(statement)
            .unwrap();
    }

    fn called(&self) -> Vec<String> {
        let calls = self.calls.borrow();
        calls
            .iter()
            .filter(|(method, _)| method != "getThreadFollowUpQueue")
            .map(|(method, _)| method.clone())
            .collect()
    }

    fn payload(&self, method: &str) -> Value {
        let calls = self.calls.borrow();
        let call = calls.iter().find(|(name, _)| name == method);
        call.map(|(_, payload)| payload.clone()).unwrap_or_default()
    }

    /// `reply` overrides the default answer of the fake supervisor.
    fn run_with<T>(
        &self,
        reply: impl Fn(&str, &Value) -> Option<Outcome<Value>>,
        run: impl FnOnce(&ThreadCommands<'_>) -> T,
    ) -> T {
        let supervisor = |method: &str, payload: Value| {
            let answer = reply(method, &payload).unwrap_or_else(|| {
                Ok(match method {
                    "closeThreadConfirmed" => json!({ "confirmed": true }),
                    "gitListWorktrees" => json!({ "worktrees": *self.trees.borrow() }),
                    _ => Value::Null,
                })
            });
            self.calls.borrow_mut().push((method.to_owned(), payload));
            Some(answer)
        };
        let run_script = |location: &Value, script: &str| {
            let call = (location.clone(), script.to_owned());
            self.scripts.borrow_mut().push(call);
            Err("exit 1".to_owned())
        };
        run(&ThreadCommands {
            db: &self.db,
            events: &self.events,
            supervisor: &supervisor,
            run_script: &run_script,
        })
    }

    fn run<T>(&self, run: impl FnOnce(&ThreadCommands<'_>) -> T) -> T {
        self.run_with(|_, _| None, run)
    }

    fn remove_group(&self, ids: &[&str]) -> Result<(), String> {
        let path = self.path("tree");
        self.run(|c| c.delete_worktree_group("p", &path, &owned(ids), &ConfirmedWork::default()))
            .map_err(|error| error.code)
    }
}

fn merged(mut base: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

fn owned(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| (*id).to_owned()).collect()
}

fn failure(message: &str) -> Option<Outcome<Value>> {
    let error = CommandError::new(502, "supervisor_bridge_error", message);
    Some(Err(error))
}

#[test]
fn finishing_archiving_and_deleting_stop_the_agent() {
    let host = Host::new();
    host.thread("a", json!({ "status": "working" }));
    let done = json!({ "kind": "set-done", "done": true });
    host.run(|c| c.edit("a", done)).unwrap();
    assert_eq!(host.row("a")["done"], true);
    host.run(|c| c.edit("a", json!({ "kind": "archive" })))
        .unwrap();
    assert_eq!(host.row("a")["archived"], true);
    host.run(|c| c.delete("a")).unwrap();
    assert!(host.row("a").is_null());
    assert_eq!(host.called(), ["closeThread"; 3]);
}

#[test]
fn a_plain_edit_leaves_the_agent_running() {
    let host = Host::new();
    host.thread("a", json!({}));
    let reopen = json!({ "kind": "set-done", "done": false });
    host.run(|c| c.edit("a", reopen)).unwrap();
    let star = json!({ "kind": "set-starred", "starred": true });
    host.run(|c| c.edit("a", star)).unwrap();
    assert_eq!(host.row("a")["starred"], true);
    assert!(host.called().is_empty());
}

#[test]
fn editing_a_missing_thread_reports_it() {
    let host = Host::new();
    let star = json!({ "kind": "set-starred", "starred": true });
    let error = host.run(|c| c.edit("gone", star)).unwrap_err();
    assert_eq!(
        (error.status, error.code.as_str()),
        (404, "thread_not_found")
    );
}

#[test]
fn a_stuck_agent_does_not_block_archiving() {
    let host = Host::new();
    host.thread("a", json!({}));
    let stuck = |method: &str, _: &Value| (method == "closeThread").then(|| failure("stuck"))?;
    host.run_with(stuck, |c| c.edit("a", json!({ "kind": "archive" })))
        .unwrap();
    assert_eq!(host.row("a")["archived"], true);
}

#[test]
fn leaving_a_pair_dissolves_the_group() {
    let host = Host::new();
    for id in ["a", "b"] {
        host.thread(id, json!({}));
        host.run(|c| c.set_group(id, Some(("g", Some("Team")))))
            .unwrap();
    }
    assert_eq!(host.row("a")["groupId"], "g");
    host.run(|c| c.set_group("a", None)).unwrap();
    assert!(host.row("a")["groupId"].is_null());
    assert!(host.row("b")["groupId"].is_null());
}

#[test]
fn a_linked_thread_keeps_its_checkout() {
    let host = Host::new();
    host.thread("a", json!({}));
    let (tree, other) = (host.path("tree"), host.path("other"));
    assert!(
        host.run(|c| c.set_worktree("a", &tree, Some("one")))
            .unwrap()
    );
    assert!(
        !host
            .run(|c| c.set_worktree("a", &tree, Some("two")))
            .unwrap()
    );
    assert_eq!(host.row("a")["worktreeBranch"], "two");
    let error = host.run(|c| c.set_worktree("a", &other, None)).unwrap_err();
    assert_eq!(error.code, "thread_checkout_conflict");
    assert_eq!(host.row("a")["worktreePath"], json!(tree));
}

#[test]
fn removing_a_group_stops_agents_then_removes_files_then_rows() {
    let host = Host::new();
    host.project(json!({ "scripts": { "cleanupScript": "make clean" } }));
    host.in_tree("a", "tree", "feature");
    host.in_tree("b", "tree", "feature");
    host.tree("tree", "feature", false);
    host.remove_group(&["a", "b"]).unwrap();
    assert_eq!(
        host.called(),
        [
            "checkThreadFolder",
            "closeThreadConfirmed",
            "closeThreadConfirmed",
            "gitListWorktrees",
            "gitListWorktrees",
            "gitRemoveWorktree",
            "forgeGetPrForBranch",
            "gitDeleteBranch",
        ]
    );
    let removal = host.payload("gitRemoveWorktree");
    assert_eq!(removal["path"], json!(host.path("tree")));
    assert_eq!(removal["expectedBranch"], "feature");
    assert_eq!(removal["deleteBranch"], false);
    assert_eq!(host.payload("gitDeleteBranch")["force"], true);
    let scripts = host.scripts.borrow();
    assert_eq!(scripts.len(), 1);
    assert_eq!(scripts[0].0["path"], json!(host.path("tree")));
    assert!(host.row("a").is_null() && host.row("b").is_null());
}

/// The `force` of the branch delete after the source host answers `lookup`.
fn forced_delete(lookup: impl Fn() -> Option<Outcome<Value>>) -> Value {
    let host = Host::new();
    host.project(json!({ "ghAccount": { "host": "github.com", "login": "sample" } }));
    host.in_tree("a", "tree", "feature");
    host.tree("tree", "feature", false);
    let path = host.path("tree");
    let reply = |method: &str, payload: &Value| match method {
        "forgeGetPrForBranch" => {
            assert_eq!(payload["branch"], "feature");
            assert_eq!(payload["ghAccount"]["login"], "sample");
            assert!(payload["withinMs"].as_u64().is_some_and(|ms| ms > 0));
            lookup()
        }
        "gitDeleteBranch" if payload["force"] == false => {
            failure("error: The branch 'feature' is not fully merged.")
        }
        _ => None,
    };
    host.run_with(reply, |c| {
        c.delete_worktree_group("p", &path, &owned(&["a"]), &ConfirmedWork::default())
    })
    .unwrap();
    assert!(host.row("a").is_null());
    host.payload("gitDeleteBranch")["force"].clone()
}

#[test]
fn an_unfinished_pull_request_keeps_unmerged_commits() {
    for state in ["open", "draft", "closed"] {
        let pr = json!({ "number": 1, "state": state });
        assert_eq!(forced_delete(|| Some(Ok(pr.clone()))), false, "{state}");
    }
}

#[test]
fn an_unknown_pull_request_state_keeps_unmerged_commits() {
    let forced = forced_delete(|| failure("The source host did not answer in time."));
    assert_eq!(forced, false);
}

#[test]
fn a_branch_without_a_pull_request_to_protect_is_deleted() {
    assert_eq!(forced_delete(|| Some(Ok(Value::Null))), true);
    let merged_pr = json!({ "number": 1, "state": "merged" });
    assert_eq!(forced_delete(|| Some(Ok(merged_pr.clone()))), true);
}

#[test]
fn a_group_that_changed_since_it_was_approved_is_kept() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    host.in_tree("b", "tree", "feature");
    host.tree("tree", "feature", false);
    for ids in [&["a"][..], &["a", "a"], &["a", "b", "c"]] {
        assert_eq!(
            host.remove_group(ids),
            Err("worktree_threads_changed".to_owned())
        );
    }
    assert!(host.called().is_empty());
}

#[test]
fn a_thread_that_joins_during_cleanup_stops_the_removal() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    host.tree("tree", "feature", false);
    let path = host.path("tree");
    let joins = |method: &str, _: &Value| {
        if method == "gitListWorktrees" {
            host.in_tree("late", "tree", "feature");
        }
        None
    };
    let error = host
        .run_with(joins, |c| {
            c.delete_worktree_group("p", &path, &owned(&["a"]), &ConfirmedWork::default())
        })
        .unwrap_err();
    assert_eq!(error.code, "worktree_threads_changed");
    assert!(!host.called().contains(&"gitRemoveWorktree".to_owned()));
    assert_eq!(host.row("a")["id"], "a");
}

#[test]
fn the_main_checkout_is_never_removed() {
    let host = Host::new();
    host.in_tree("a", "root", "main");
    let path = host.path("root");
    let error = host
        .run(|c| c.delete_worktree_group("p", &path, &owned(&["a"]), &ConfirmedWork::default()))
        .unwrap_err();
    assert_eq!(error.message, "Cannot remove the main worktree.");
    assert!(!host.called().contains(&"gitRemoveWorktree".to_owned()));
}

#[test]
fn an_agent_that_does_not_stop_keeps_the_worktree() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    host.tree("tree", "feature", false);
    let path = host.path("tree");
    let running = |method: &str, _: &Value| {
        (method == "closeThreadConfirmed").then(|| Ok(json!({ "confirmed": false })))
    };
    let result = host.run_with(running, |c| {
        c.delete_worktree_group("p", &path, &owned(&["a"]), &ConfirmedWork::default())
    });
    let error = result.unwrap_err();
    assert_eq!(
        (error.status, error.code.as_str()),
        (409, "thread_stop_unconfirmed")
    );
    assert_eq!(host.called(), ["checkThreadFolder", "closeThreadConfirmed"]);
    assert_eq!(host.row("a")["id"], "a");
}

#[test]
fn a_moved_worktree_is_found_by_its_branch() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    host.tree("moved", "feature", false);
    host.remove_group(&["a"]).unwrap();
    let removal = host.payload("gitRemoveWorktree");
    assert_eq!(removal["path"], json!(host.path("moved")));
}

#[test]
fn a_worktree_that_is_already_gone_only_loses_its_threads() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    host.remove_group(&["a"]).unwrap();
    assert_eq!(
        host.called(),
        [
            "checkThreadFolder",
            "closeThreadConfirmed",
            "gitListWorktrees"
        ]
    );
    assert!(host.row("a").is_null());
}

#[test]
fn a_branch_switched_during_removal_is_read_again() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    host.tree("tree", "feature", false);
    let path = host.path("tree");
    let switched = Cell::new(false);
    let reply = |method: &str, _: &Value| {
        if method != "gitRemoveWorktree" || switched.replace(true) {
            return None;
        }
        host.trees.borrow_mut()[1]["branch"] = json!("other");
        failure("Expected worktree branch 'feature', found 'other'.")
    };
    host.run_with(reply, |c| {
        c.delete_worktree_group("p", &path, &owned(&["a"]), &ConfirmedWork::default())
    })
    .unwrap();
    assert_eq!(host.payload("gitDeleteBranch")["branch"], "other");
}

#[test]
fn bulk_delete_removes_only_worktrees_it_fully_covers() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    host.in_tree("b", "shared", "shared");
    host.in_tree("c", "shared", "shared");
    host.tree("tree", "feature", false);
    host.tree("shared", "shared", false);
    let request = RemoveThreads {
        thread_ids: &owned(&["a", "b"]),
        archive: false,
        worktrees: true,
        confirmed_work: ConfirmedWork::default(),
    };
    host.run(|c| c.remove_threads(&request)).unwrap();
    let removed: Vec<Value> = host
        .calls
        .borrow()
        .iter()
        .filter(|(method, _)| method == "gitRemoveWorktree")
        .map(|(_, payload)| payload["path"].clone())
        .collect();
    assert_eq!(removed, [json!(host.path("tree"))]);
    assert!(host.row("a").is_null() && host.row("b").is_null());
    assert_eq!(host.row("c")["id"], "c");
}

#[test]
fn bulk_delete_keeps_the_checkout_but_removes_threads_when_stop_is_unconfirmed() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    host.in_tree("b", "tree", "feature");
    host.tree("tree", "feature", false);
    let (_, events) = host.events.subscribe();
    let request = RemoveThreads {
        thread_ids: &owned(&["a", "b"]),
        archive: false,
        worktrees: true,
        confirmed_work: ConfirmedWork::default(),
    };
    let running = |method: &str, _: &Value| {
        (method == "closeThreadConfirmed").then(|| Ok(json!({ "confirmed": false })))
    };
    host.run_with(running, |c| c.remove_threads(&request))
        .unwrap();
    assert!(host.row("a").is_null() && host.row("b").is_null());
    assert_eq!(
        changes(&events),
        [(json!(["a", "b"]), false), (json!(["a", "b"]), true)]
    );
    assert_eq!(
        host.called(),
        [
            "checkThreadFolder",
            "checkThreadFolder",
            "closeThreadConfirmed",
            "closeThread",
            "closeThread"
        ]
    );
    assert!(host.scripts.borrow().is_empty());
}

#[test]
fn bulk_delete_does_not_ignore_a_missing_stop_confirmation() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    let request = RemoveThreads {
        thread_ids: &owned(&["a"]),
        archive: false,
        worktrees: true,
        confirmed_work: ConfirmedWork::default(),
    };
    let malformed =
        |method: &str, _: &Value| (method == "closeThreadConfirmed").then(|| Ok(json!({})));
    let error = host
        .run_with(malformed, |c| c.remove_threads(&request))
        .unwrap_err();
    assert_eq!(error.code, "worktree_remove_failed");
    assert_eq!(host.row("a")["id"], "a");
}

#[test]
fn bulk_delete_keeps_the_threads_of_a_worktree_it_could_not_remove() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    host.thread("b", json!({}));
    host.tree("tree", "feature", false);
    let request = RemoveThreads {
        thread_ids: &owned(&["a", "b"]),
        archive: false,
        worktrees: true,
        confirmed_work: ConfirmedWork::default(),
    };
    let locked = |method: &str, _: &Value| {
        (method == "gitRemoveWorktree").then(|| failure("Permission denied"))?
    };
    let error = host
        .run_with(locked, |c| c.remove_threads(&request))
        .unwrap_err();
    assert_eq!(error.message, "Permission denied");
    assert_eq!(host.row("a")["id"], "a");
    assert!(host.row("b").is_null());
}

#[test]
fn bulk_delete_keeps_only_the_worktree_that_could_not_be_checked() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    host.in_tree("b", "other", "other");
    host.tree("tree", "feature", false);
    host.tree("other", "other", false);
    let request = RemoveThreads {
        thread_ids: &owned(&["a", "b"]),
        archive: false,
        worktrees: true,
        confirmed_work: ConfirmedWork::default(),
    };
    let tree = host.path("tree");
    let unreadable = |method: &str, payload: &Value| {
        (method == "checkThreadFolder" && payload["path"] == tree.as_str())
            .then(|| Err(CommandError::new(502, "repository_check_failed", "tree")))
    };
    let error = host
        .run_with(unreadable, |c| c.remove_threads(&request))
        .unwrap_err();
    assert_eq!(error.code, "repository_check_failed");
    assert_eq!(host.row("a")["id"], "a");
    assert!(host.row("b").is_null());
    assert_eq!(
        host.payload("gitRemoveWorktree")["path"],
        json!(host.path("other"))
    );
}

#[test]
fn bulk_archive_stops_every_agent() {
    let host = Host::new();
    host.thread("a", json!({}));
    host.thread("b", json!({}));
    let ids = owned(&["a", "b"]);
    let request = |thread_ids| RemoveThreads {
        thread_ids,
        archive: true,
        worktrees: false,
        confirmed_work: ConfirmedWork::default(),
    };
    host.run(|c| c.remove_threads(&request(&ids))).unwrap();
    assert_eq!(host.row("b")["archived"], true);
    assert_eq!(host.called(), ["closeThread"; 2]);
    let twice = owned(&["a", "a"]);
    let error = host
        .run(|c| c.remove_threads(&request(&twice)))
        .unwrap_err();
    assert_eq!(error.status, 400);
}

#[test]
fn experiment_candidates_are_never_touched() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    host.tree("tree", "feature", false);
    let store = json!({ "version": 1, "state": { "experiments": { "e": {
        "id": "e", "projectId": "p", "candidates": [{
            "threadId": "a", "worktreeBranch": "feature", "worktreePath": host.path("tree"),
        }],
    } } } });
    host.sql(&format!(
        "INSERT INTO app_state(key,value) VALUES ('poracode-experiments-v1','{store}')"
    ));
    let tree = host.path("tree");
    let ids = owned(&["a"]);
    let request = RemoveThreads {
        thread_ids: &ids,
        archive: false,
        worktrees: true,
        confirmed_work: ConfirmedWork::default(),
    };
    let done = json!({ "kind": "set-done", "done": true });
    host.run(|c| {
        for result in [
            c.edit("a", json!({ "kind": "archive" })),
            c.edit("a", done),
            c.delete("a"),
            c.remove_threads(&request),
            c.delete_worktree_group("p", &tree, &ids, &ConfirmedWork::default()),
            c.set_worktree("a", &tree, None).map(|_| ()),
        ] {
            assert_eq!(result.unwrap_err().code, "experiment_owned");
        }
    });
    assert!(host.called().is_empty());
}

fn chat(host: &Host) {
    host.thread(
        "a",
        json!({
            "presentationMode": "gui", "status": "idle", "canResumeWithConfig": true,
            "config": { "model": "m1", "mcpServerOverrides": { "tools": false } },
            "sessionRef": { "providerSessionId": "s1" },
        }),
    );
}

fn switch(from: &str) -> Value {
    json!({
        "threadId": "a", "agentKind": "second", "config": { "model": "m2" },
        "presentationMode": "gui", "prompt": "go on",
        "providerSwitch": { "fromAgentKind": from },
    })
}

#[test]
fn a_provider_switch_saves_the_new_provider_before_it_starts() {
    let host = Host::new();
    chat(&host);
    let during = |method: &str, payload: &Value| {
        assert_eq!(method, "startThread");
        assert_eq!(payload["prompt"], "go on");
        assert_eq!(payload["config"]["mcpServerOverrides"]["tools"], false);
        let row = host.row("a");
        assert_eq!(row["agentKind"], "second");
        assert_eq!(row["status"], "launching");
        assert!(row["sessionRef"].is_null());
        None
    };
    host.run_with(during, |c| c.switch_provider(&switch("sample")))
        .unwrap();
    assert_eq!(host.row("a")["config"]["model"], "m2");
}

#[test]
fn a_stale_or_terminal_switch_changes_nothing() {
    let host = Host::new();
    chat(&host);
    let failure = host
        .run(|c| c.switch_provider(&switch("third")))
        .unwrap_err();
    assert_eq!(failure.error.code, "provider_switch_stale");
    assert!(!failure.dispatched);
    host.thread("a", json!({ "presentationMode": "terminal" }));
    let failure = host
        .run(|c| c.switch_provider(&switch("sample")))
        .unwrap_err();
    assert_eq!(failure.error.code, "provider_switch_requires_gui");
    assert!(host.called().is_empty());
    assert_eq!(host.row("a")["agentKind"], "sample");
}

#[test]
fn a_failed_switch_returns_to_the_previous_provider() {
    for (code, keeps_session) in [
        ("thread_launch_failed", true),
        ("supervisor_bridge_error", false),
    ] {
        let host = Host::new();
        chat(&host);
        let fails = |_: &str, _: &Value| Some(Err(CommandError::new(502, code, "no")));
        let failure = host
            .run_with(fails, |c| c.switch_provider(&switch("sample")))
            .unwrap_err();
        assert!(failure.dispatched);
        let row = host.row("a");
        assert_eq!(row["agentKind"], "sample", "{code}");
        assert_eq!(row["config"]["model"], "m1", "{code}");
        assert_eq!(row["status"], "idle", "{code}");
        assert_eq!(!row["sessionRef"].is_null(), keeps_session, "{code}");
    }
}

#[test]
fn a_failed_switch_does_not_undo_a_newer_change() {
    let host = Host::new();
    chat(&host);
    let changed = |_: &str, _: &Value| {
        host.sql("UPDATE threads SET agent_kind='third' WHERE id='a'");
        failure("no")
    };
    host.run_with(changed, |c| c.switch_provider(&switch("sample")))
        .unwrap_err();
    assert_eq!(host.row("a")["agentKind"], "third");
}

#[test]
fn a_thread_cannot_start_while_its_worktree_is_removed() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    host.tree("tree", "feature", false);
    let path = host.path("tree");
    let refused = || host.db.removals().refused_start("a", Some("p")).is_some();
    let during = Cell::new(false);
    let reply = |method: &str, _: &Value| {
        if method == "gitRemoveWorktree" {
            during.set(refused());
        }
        None
    };
    host.run_with(reply, |c| {
        c.delete_worktree_group("p", &path, &owned(&["a"]), &ConfirmedWork::default())
    })
    .unwrap();
    assert!(during.get());
    assert!(!refused(), "released when the command ends");
}

#[test]
fn a_thread_being_removed_is_not_deleted_a_second_time() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    host.tree("tree", "feature", false);
    let path = host.path("tree");
    let seconds = RefCell::new(Vec::new());
    let reply = |method: &str, _: &Value| {
        if method == "gitRemoveWorktree" {
            let ids = owned(&["a"]);
            let bulk = RemoveThreads {
                thread_ids: &ids,
                archive: false,
                worktrees: false,
                confirmed_work: ConfirmedWork::default(),
            };
            seconds.borrow_mut().extend([
                host.run(|c| c.delete("a")),
                host.run(|c| c.delete_worktree_group("p", &path, &ids, &ConfirmedWork::default())),
                host.run(|c| c.remove_threads(&bulk)),
            ]);
        }
        None
    };
    host.run_with(reply, |c| {
        c.delete_worktree_group("p", &path, &owned(&["a"]), &ConfirmedWork::default())
    })
    .unwrap();
    let codes: Vec<_> = seconds
        .into_inner()
        .into_iter()
        .map(|result| result.err().map(|error| (error.status, error.code)))
        .collect();
    let refused = Some((409, "thread_removal_in_progress".to_owned()));
    assert_eq!(codes, [refused.clone(), refused.clone(), refused]);
    // Once the removal is over, deleting again is still accepted.
    host.run(|c| c.delete("a")).unwrap();
}

impl Host {
    /// The archived state another client reads for a thread, `None` once its
    /// row is gone.
    fn seen(&self, id: &str) -> Option<bool> {
        let negotiation = json!({ "mode": "page", "order": "manual", "limit": 100,
            "projectLimit": 100, "summaries": false,
            "caps": { "maxWireBytes": 4_000_000, "maxDecodeBytes": 8_000_000,
                "softPackWireBytes": 4_000_000 } });
        let page = self
            .db
            .catalog_thread_page_with_git(
                &json!({ "negotiation": negotiation, "projection": {}, "cursor": null }),
                &|_| json!({}),
            )
            .unwrap();
        let page: Value = match page {
            Value::String(body) => serde_json::from_str(&body).unwrap(),
            page => page,
        };
        let rows = page["threads"].as_array().unwrap();
        let row = rows.iter().find(|row| row["id"] == id)?;
        Some(row["archived"] == true)
    }
}

/// The thread changes published since the last call, as ids and `deleted`.
fn changes(events: &std::sync::mpsc::Receiver<(u64, String)>) -> Vec<(Value, bool)> {
    events
        .try_iter()
        .filter_map(|(_, frame)| {
            let frame: Value = serde_json::from_str(&frame).unwrap();
            let event = &frame["event"];
            (event["type"] == "remote-threads-changed")
                .then(|| (event["threadIds"].clone(), event["deleted"] == true))
        })
        .collect()
}

#[test]
fn other_clients_hide_a_thread_before_its_worktree_is_removed() {
    for fails in [false, true] {
        for bulk in [false, true] {
            let host = Host::new();
            host.in_tree("a", "tree", "feature");
            host.tree("tree", "feature", false);
            let path = host.path("tree");
            let (_, events) = host.events.subscribe();
            assert_eq!(host.seen("a"), Some(false));
            let during = RefCell::new(None);
            let reply = |method: &str, _: &Value| {
                // Stopping the agent is the first slow step.
                if method == "closeThreadConfirmed" {
                    during.replace(Some((changes(&events), host.seen("a"))));
                }
                (fails && method == "gitRemoveWorktree").then(|| failure("Permission denied"))?
            };
            let ids = owned(&["a"]);
            let result = host.run_with(reply, |c| {
                if bulk {
                    c.remove_threads(&RemoveThreads {
                        thread_ids: &ids,
                        archive: false,
                        worktrees: true,
                        confirmed_work: ConfirmedWork::default(),
                    })
                } else {
                    c.delete_worktree_group("p", &path, &ids, &ConfirmedWork::default())
                }
            });
            assert_eq!(result.is_err(), fails);
            let announced = (vec![(json!(["a"]), false)], Some(true));
            assert_eq!(during.into_inner(), Some(announced));
            // The row is gone, or it is visible again after a failure.
            assert_eq!(changes(&events), [(json!(["a"]), !fails)]);
            assert_eq!(host.seen("a"), fails.then_some(false));
        }
    }
}

#[test]
fn finishing_and_archiving_are_announced_before_the_agent_stops() {
    for change in [
        json!({ "kind": "set-done", "done": true }),
        json!({ "kind": "archive" }),
    ] {
        let host = Host::new();
        host.thread("a", json!({ "status": "working" }));
        let (_, events) = host.events.subscribe();
        let before_close = RefCell::new(Vec::new());
        let reply = |method: &str, _: &Value| {
            assert_eq!(method, "closeThread");
            before_close.borrow_mut().extend(changes(&events));
            None
        };
        host.run_with(reply, |c| c.edit("a", change)).unwrap();
        assert_eq!(before_close.into_inner(), [(json!(["a"]), false)]);
    }
}

#[test]
fn a_refused_group_removal_leaves_the_thread_visible() {
    let host = Host::new();
    host.in_tree("a", "tree", "feature");
    host.in_tree("b", "tree", "feature");
    let (_, events) = host.events.subscribe();
    assert!(host.remove_group(&["a"]).is_err());
    // A client that read the claimed row meanwhile reads it again.
    assert_eq!(changes(&events), [(json!(["a"]), false)]);
    assert_eq!(host.seen("a"), Some(false));
}

#[test]
fn a_delete_is_announced_before_the_agent_stops() {
    for ids in [&["a"][..], &["a", "b"]] {
        let host = Host::new();
        let ids = owned(ids);
        for id in &ids {
            host.thread(id, json!({}));
        }
        let (_, events) = host.events.subscribe();
        let before_close = RefCell::new(Vec::new());
        let reply = |method: &str, _: &Value| {
            if method == "closeThread" {
                before_close.borrow_mut().extend(changes(&events));
            }
            None
        };
        host.run_with(reply, |c| match &ids[..] {
            [id] => c.delete(id),
            _ => c.remove_threads(&RemoveThreads {
                thread_ids: &ids,
                archive: false,
                worktrees: false,
                confirmed_work: ConfirmedWork::default(),
            }),
        })
        .unwrap();
        assert_eq!(before_close.into_inner(), [(json!(ids), true)]);
    }
}

#[test]
fn a_row_read_during_removal_is_shown_as_archived() {
    let host = Host::new();
    let ids = owned(&["a"]);
    let row = || json!({ "id": "a", "archived": false, "updatedAt": NOW });
    let read = || {
        let mut row = row();
        host.db.removals().overlay(&mut row);
        row
    };
    let archived = json!({ "id": "a", "archived": true, "archivedAt": NOW, "updatedAt": NOW });
    let removing = host.db.removals().remove_threads(&ids);
    assert_eq!(read(), archived);
    drop(removing);
    assert_eq!(read(), row());
    // The threads of a project being removed.
    let hidden = host.db.removals().hide_threads(&ids);
    assert_eq!(read(), archived);
    drop(hidden);
    assert_eq!(read(), row());
}

/// Two thread folders with several repositories, `one` and `two`, and a thread
/// without a worktree.
fn two_thread_folders() -> Host {
    let host = Host::new();
    host.in_tree("a", "one", "fix");
    host.in_tree("b", "two", "fix");
    host.thread("c", json!({}));
    for tree in ["one", "two"] {
        let row = json!({
            "worktreePath": host.path(tree), "repositoryId": "api", "projectId": "p",
            "name": "api", "locationKind": "posix", "sourcePath": host.path("root"),
            "checkoutPath": host.path(tree), "branch": "fix", "createdByUs": true,
            "state": "ready",
        });
        let row = serde_json::from_value(row).unwrap();
        host.db.save_worktree_repositories(&[row]).unwrap();
    }
    host
}

fn seen(uncommitted: u64) -> ConfirmedWork {
    let entry = json!({ "repositoryId": "api", "uncommitted": uncommitted, "unpushed": 0 });
    ConfirmedWork::read(&json!({ "confirmedRepositoryWork": [entry] })).unwrap()
}

/// Folders whose name is in `at_risk` hold one uncommitted file.
fn risky(host: &Host, at_risk: &[&str]) -> impl Fn(&str, &Value) -> Option<Outcome<Value>> + use<> {
    let at_risk: Vec<String> = at_risk.iter().map(|tree| host.path(tree)).collect();
    move |method, payload| {
        let holds_work = at_risk.iter().any(|path| payload["path"] == path.as_str());
        match method {
            "checkThreadFolder" => Some(
                if holds_work && payload["confirmedRepositoryWork"][0]["uncommitted"] != 1 {
                    Err(CommandError::new(409, "repository_work_at_risk", "api"))
                } else {
                    Ok(json!({ "workAtRisk": holds_work }))
                },
            ),
            "removeThreadFolder" => Some(Ok(json!([]))),
            _ => None,
        }
    }
}

#[test]
fn bulk_delete_with_unsaved_work_stops_before_anything_happens() {
    let ids = owned(&["a", "b", "c"]);
    for (at_risk, confirmed_work, expected) in [
        (
            &["two"][..],
            ConfirmedWork::default(),
            "repository_work_at_risk",
        ),
        (&["two"], seen(0), "repository_work_at_risk"),
        (
            &["one", "two"],
            ConfirmedWork::default(),
            "repository_work_at_risk",
        ),
        // Nobody can tell which folder the entry is for.
        (&["one", "two"], seen(1), "invalid_request"),
        (&["one", "two"], seen(0), "invalid_request"),
    ] {
        let host = two_thread_folders();
        let request = RemoveThreads {
            thread_ids: &ids,
            archive: false,
            worktrees: true,
            confirmed_work,
        };
        let refused = host
            .run_with(risky(&host, at_risk), |c| c.remove_threads(&request))
            .unwrap_err();
        assert_eq!(refused.code, expected);
        assert_eq!(host.called(), ["checkThreadFolder"; 2]);
        for id in ["a", "b", "c"] {
            assert_eq!(host.row(id)["id"], id);
        }
    }
}

#[test]
fn bulk_delete_takes_a_confirmation_for_the_only_folder_with_work() {
    let host = two_thread_folders();
    let request = RemoveThreads {
        thread_ids: &owned(&["a", "b", "c"]),
        archive: false,
        worktrees: true,
        confirmed_work: seen(1),
    };
    host.run_with(risky(&host, &["two"]), |c| c.remove_threads(&request))
        .unwrap();
    let list = json!([{ "repositoryId": "api", "uncommitted": 1, "unpushed": 0 }]);
    let calls = host.calls.borrow();
    for (_, removal) in calls.iter().filter(|(m, _)| m == "removeThreadFolder") {
        let expected = if removal["path"] == host.path("two").as_str() {
            &list
        } else {
            &Value::Null
        };
        assert_eq!(&removal["confirmedRepositoryWork"], expected);
    }
    drop(calls);
    assert!(host.row("a").is_null() && host.row("b").is_null() && host.row("c").is_null());
}

#[test]
fn bulk_delete_does_not_use_a_confirmation_for_a_second_folder() {
    let host = two_thread_folders();
    let request = RemoveThreads {
        thread_ids: &owned(&["a", "b", "c"]),
        archive: false,
        worktrees: true,
        confirmed_work: seen(1),
    };
    let one_goes = std::cell::Cell::new(false);
    let (early, late) = (risky(&host, &["one"]), risky(&host, &["one", "two"]));
    let refused = host
        .run_with(
            |method, payload| {
                one_goes.set(one_goes.get() || method == "removeThreadFolder");
                // An agent writes to the second folder while the first one goes.
                if one_goes.get() {
                    late(method, payload)
                } else {
                    early(method, payload)
                }
            },
            |c| c.remove_threads(&request),
        )
        .unwrap_err();
    assert_eq!(refused.code, "repository_work_at_risk");
    assert_eq!(
        host.called()
            .iter()
            .filter(|m| *m == "removeThreadFolder")
            .count(),
        1
    );
}

#[test]
fn unarchive_is_refused_while_removal_is_in_progress() {
    let host = Host::new();
    host.thread("a", json!({ "archived": true, "archivedAt": NOW }));
    let ids = owned(&["a"]);
    let removing = host.db.removals().remove_threads(&ids);
    let err = host
        .run(|c| c.edit("a", json!({ "kind": "unarchive" })))
        .unwrap_err();
    assert_eq!(err.status, 409);
    assert_eq!(err.code, "thread_removal_in_progress");
    // Direct DB metadata patch and catalog_thread_edit (used by CLI admin and v1 HTTP)
    // must also be rejected under the DB lock while a removal claim is held.
    let direct_edit = host
        .db
        .execute_op(
            "catalog_thread_edit",
            &json!({ "threadId": "a", "changes": [{ "kind": "unarchive" }], "now": NOW }),
        )
        .unwrap_err();
    assert_eq!(direct_edit.code, "thread_removal_in_progress");
    assert!(
        host.db
            .update_thread_metadata("a", &json!({ "archived": false }), &host.events)
            .is_err()
    );
    assert_eq!(host.row("a")["archived"], true);
    drop(removing);
    host.run(|c| c.edit("a", json!({ "kind": "unarchive" })))
        .unwrap();
    assert_eq!(host.row("a")["archived"], false);
}
