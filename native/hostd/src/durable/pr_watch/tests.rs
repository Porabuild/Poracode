#![allow(clippy::expect_used, clippy::unwrap_used, clippy::indexing_slicing)]

use std::sync::mpsc::Receiver;

use super::check::{AUTO_FIX_UNAVAILABLE, WATCH_CHANGED};
use super::*;
use crate::durable::schedule_launch::tests::launching;

const AT: &str = "2026-01-01T00:00:00.000Z";

/// What the fake source host, git and agents answer.
#[derive(Clone)]
struct World {
    pr: Value,
    checks: Value,
    agents: Value,
    worktree: Result<Value, &'static str>,
    /// The PR state a read shows after a merge request.
    state_after_merge: &'static str,
    head_branch: &'static str,
}

fn account() -> Value {
    json!({"forge": "github", "host": "https://github.com", "login": "me"})
}

fn scope() -> Value {
    json!({
        "version": 1, "forge": "github", "host": "https://github.com",
        "repository": "o/r", "account": account()
    })
}

fn pull_request(checks_status: &str, merge_state: &str) -> Value {
    json!({
        "number": 7, "state": "open", "isDraft": false, "headSha": "abc",
        "baseBranch": "main", "updatedAt": AT, "mergeable": "MERGEABLE",
        "mergeStateStatus": merge_state, "checksStatus": checks_status,
        "source": {
            "forge": "github", "host": "https://github.com", "repository": "o/r",
            "account": account(),
            "capabilities": {
                "autoFix": true, "autoMerge": true, "expectedHeadMerge": true,
                "reviewThreads": true, "mergeMethods": ["merge", "squash", "rebase"]
            }
        }
    })
}

fn check(conclusion: &str, state: &str) -> Value {
    json!([{"name": "unit", "state": state, "conclusion": conclusion}])
}

fn ready_agent() -> Value {
    json!({"windows": [{
        "kind": "codex", "installed": true, "authState": "authenticated",
        "capabilities": {"presentationModes": ["terminal", "gui"]}
    }], "wsl": []})
}

impl World {
    fn failing() -> Self {
        Self {
            pr: pull_request("FAILURE", "BLOCKED"),
            checks: check("FAILURE", "COMPLETED"),
            agents: ready_agent(),
            worktree: Ok(json!({"path": "/wt/feat-x"})),
            state_after_merge: "merged",
            head_branch: "feat/x",
        }
    }

    fn green() -> Self {
        Self {
            pr: pull_request("SUCCESS", "CLEAN"),
            checks: check("SUCCESS", "COMPLETED"),
            ..Self::failing()
        }
    }
}

struct Host {
    svc: Arc<DurableServices>,
    requests: Receiver<(String, Value)>,
    _lease: crate::ownership::OwnerLease,
    _dir: tempfile::TempDir,
}

fn host(world: World) -> Host {
    let dir = tempfile::tempdir().expect("tempdir");
    let mut merged = false;
    let (svc, lease, requests) = launching(dir.path(), move |method| {
        let mut pr = world.pr.clone();
        if merged {
            pr["state"] = json!(world.state_after_merge);
        }
        Ok(match method {
            "forgeGetPrForBranch" => pr,
            "forgeGetPrDetails" => json!({"pr": pr, "details": {
                "title": "Fix it", "baseBranch": "main", "headBranch": world.head_branch,
                "source": pr["source"], "checks": world.checks, "reviews": [],
                "commits": [{"oid": "abc"}]
            }}),
            "forgeGetPrReviewComments" => json!({"threads": []}),
            "forgeMergePrAtHead" => {
                merged = true;
                json!({})
            }
            "getAgentStatuses" => world.agents.clone(),
            "gitListWorktrees" => {
                json!({"worktrees": [{"path": "/repo", "branch": "main", "isMain": true}]})
            }
            "gitAddWorktree" => return world.worktree.clone(),
            "getGitStatus" => json!({
                "branch": "main", "hasRemote": true, "tracking": "origin/main",
                "ahead": 0, "staged": [], "unstaged": []
            }),
            _ => json!({}),
        })
    });
    svc.db
        .upsert_project(
            &json!({"id": "p", "name": "P",
                "location": {"kind": "posix", "path": "/repo"}, "createdAt": AT}),
            0,
            &svc.events,
        )
        .expect("project");
    Host {
        svc,
        requests,
        _lease: lease,
        _dir: dir,
    }
}

fn input(watching: bool, merging: bool) -> Value {
    json!({
        "projectId": "p", "prNumber": 7, "headBranch": "feat/x",
        "watchEnabled": watching, "autoMerge": merging,
        "agentKind": "codex", "config": {"model": "m"}
    })
}

impl Host {
    fn save(&self, input: &Value, scope: Option<&Value>) -> Result<Value, String> {
        self.svc.db.save_pr_watch(input, scope, &self.svc.events)
    }

    fn watch_for(&self, watching: bool, merging: bool) {
        self.save(&input(watching, merging), Some(&scope()))
            .expect("save watch");
    }

    fn pass(&self) -> PrWatchTickStats {
        self.svc.tick_pr_watches_once(0).expect("pass")
    }

    fn watch(&self) -> Option<Value> {
        self.svc.db.pr_watch("p", 7)
    }

    /// The requests made since the last call.
    fn calls(&self) -> Vec<(String, Value)> {
        self.requests.try_iter().collect()
    }

    fn add_thread(&self, id: &str, status: &str, link: Value) {
        let mut thread = json!({
            "id": id, "projectId": "p", "title": "T", "agentKind": "codex",
            "config": {}, "status": status, "attention": "none",
            "canResumeWithConfig": false, "archived": false, "done": false,
            "starred": false, "presentationMode": "gui", "createdAt": AT, "updatedAt": AT
        });
        for (key, value) in link.as_object().into_iter().flatten() {
            thread[key] = value.clone();
        }
        self.svc
            .db
            .upsert_thread(&thread, 0, &self.svc.events)
            .expect("thread");
    }

    fn thread(&self, id: &str) -> Value {
        self.svc
            .db
            .execute_op("read_thread", &json!({"id": id}))
            .expect("thread")
    }
}

fn named<'a>(calls: &'a [(String, Value)], method: &str) -> Vec<&'a Value> {
    calls
        .iter()
        .filter(|(name, _)| name == method)
        .map(|(_, payload)| payload)
        .collect()
}

#[test]
fn a_failed_check_launches_one_fix_on_the_pr_branch() {
    let host = host(World::failing());
    host.watch_for(true, false);

    assert_eq!(host.pass().updated, 1);

    let watch = host.watch().expect("watch");
    let thread_id = watch["activeThreadId"]
        .as_str()
        .expect("fix thread")
        .to_owned();
    assert_eq!(watch["worktreePath"], "/wt/feat-x");
    assert_eq!(watch["lastError"], Value::Null);
    let thread = host.thread(&thread_id);
    assert_eq!(thread["title"], "PR #7: Fix it");
    assert_eq!(thread["presentationMode"], "gui");
    assert_eq!(thread["prNumber"], 7);
    assert_eq!(thread["worktreeBranch"], "feat/x");
    let calls = host.calls();
    let add = named(&calls, "gitAddWorktree")[0];
    assert_eq!(add["branch"], "feat/x");
    assert_eq!(add["createBranch"], false);
    let start = named(&calls, "startThread")[0];
    assert_eq!(start["projectLocation"]["path"], "/wt/feat-x");
    let prompt = start["prompt"].as_str().expect("prompt");
    assert!(
        prompt.contains("- Failing check: unit (FAILURE)"),
        "{prompt}"
    );
    assert!(prompt.contains("origin/feat/x"), "{prompt}");

    // While the fix runs nothing is read; afterwards the same failure waits.
    host.pass();
    assert!(named(&host.calls(), "forgeGetPrForBranch").is_empty());
    host.add_thread(&thread_id, "idle", json!({}));
    host.pass();
    let calls = host.calls();
    assert!(!named(&calls, "forgeGetPrDetails").is_empty());
    assert!(named(&calls, "startThread").is_empty());
}

#[test]
fn a_fix_needs_a_checkout_of_the_pr_branch_and_a_usable_agent() {
    let host_without_branch = host(World {
        worktree: Err("branch is checked out elsewhere"),
        ..World::failing()
    });
    host_without_branch.watch_for(true, false);
    host_without_branch.pass();
    let watch = host_without_branch.watch().expect("watch");
    assert_eq!(watch["blockedReason"], "worktree-unavailable");
    assert_eq!(watch["lastCheckKey"], Value::Null);
    assert!(named(&host_without_branch.calls(), "startThread").is_empty());

    let host_without_agent = host(World {
        agents: json!({"windows": [], "wsl": []}),
        ..World::failing()
    });
    host_without_agent.watch_for(true, false);
    host_without_agent.pass();
    assert_eq!(
        host_without_agent.watch().expect("watch")["blockedReason"],
        "agent-unavailable"
    );
    let calls = host_without_agent.calls();
    assert!(named(&calls, "gitAddWorktree").is_empty());
    assert!(named(&calls, "startThread").is_empty());
}

#[test]
fn a_green_pull_request_merges_at_the_inspected_head() {
    let host = host(World::green());
    host.watch_for(false, true);
    host.add_thread("linked", "idle", json!({"prNumber": 7}));
    host.add_thread("busy", "working", json!({"prNumber": 7}));
    host.add_thread("other", "idle", json!({"prNumber": 8}));

    host.pass();

    assert_eq!(host.watch(), None);
    let calls = host.calls();
    let merge = named(&calls, "forgeMergePrAtHead")[0];
    assert_eq!(merge["expectedHeadSha"], "abc");
    assert_eq!(merge["method"], "squash");
    assert_eq!(merge["forgeAccount"], account());
    assert_eq!(merge["forgeRepository"], "o/r");
    assert_eq!(named(&calls, "gitPull")[0]["remote"], "origin");
    assert_eq!(host.thread("linked")["done"], true);
    assert_eq!(host.thread("other")["done"], false);

    // The busy thread is finished once its turn ends.
    assert_eq!(host.thread("busy")["done"], false);
    host.svc.observe_pr_watch_event(
        &json!({"type": "thread-state", "threadId": "busy", "status": "idle"}),
    );
    host.pass();
    assert_eq!(host.thread("busy")["done"], true);
}

#[test]
fn auto_merge_waits_for_checks_and_never_resubmits_a_head() {
    let pending = host(World {
        pr: pull_request("PENDING", "CLEAN"),
        checks: check("", "IN_PROGRESS"),
        ..World::green()
    });
    pending.watch_for(false, true);
    pending.pass();
    assert!(named(&pending.calls(), "forgeMergePrAtHead").is_empty());

    // Accepted, but still open: a merge queue holds it.
    let queued = host(World {
        state_after_merge: "open",
        ..World::green()
    });
    queued.watch_for(false, true);
    queued.pass();
    assert_eq!(
        queued.watch().expect("watch")["lastCheckKey"],
        "forge-merge-v1:abc"
    );
    queued.calls();
    queued.pass();
    assert!(named(&queued.calls(), "forgeMergePrAtHead").is_empty());
}

#[test]
fn a_finished_or_orphaned_watch_is_removed() {
    let mut closed = pull_request("SUCCESS", "CLEAN");
    closed["state"] = json!("closed");
    let host_closed = host(World {
        pr: closed,
        ..World::green()
    });
    host_closed.watch_for(true, true);
    host_closed.pass();
    assert_eq!(host_closed.watch(), None);

    let host_gone = host(World::green());
    host_gone.watch_for(false, true);
    host_gone
        .svc
        .db
        .execute_op("delete_project", &json!({"projectId": "p"}))
        .expect("delete project");
    host_gone.pass();
    assert_eq!(host_gone.watch(), None);
}

#[test]
fn a_changed_pull_request_is_reported_instead_of_acted_on() {
    let host = host(World {
        head_branch: "someone-else",
        ..World::failing()
    });
    host.watch_for(true, true);

    assert_eq!(host.pass().errors, 1);

    assert_eq!(host.watch().expect("watch")["lastError"], WATCH_CHANGED);
    let calls = host.calls();
    assert!(named(&calls, "startThread").is_empty());
    assert!(named(&calls, "forgeMergePrAtHead").is_empty());
}

#[test]
fn a_failed_fix_turn_frees_the_watch_and_keeps_the_error() {
    let host = host(World::failing());
    host.watch_for(true, false);
    host.pass();
    let thread_id = host.watch().expect("watch")["activeThreadId"].clone();

    host.svc.observe_pr_watch_event(&json!({
        "type": "thread-state", "threadId": thread_id, "status": "error",
        "errorMessage": "agent crashed"
    }));
    host.svc.settle_ended_threads().expect("settle");

    let watch = host.watch().expect("watch");
    assert_eq!(watch["activeThreadId"], Value::Null);
    assert_eq!(watch["lastError"], "agent crashed");
}

#[test]
fn saving_a_watch_keeps_what_was_learned_until_its_target_changes() {
    let host = host(World::green());
    host.watch_for(true, false);
    let learned = json!({"lastCheckKey": "seen", "activeThreadId": "t", "lastError": "old"});
    host.svc
        .patch_pr_watch(&("p".to_owned(), 7), learned)
        .expect("learn");

    let toggled = host.save(&input(true, true), None).expect("toggle");
    assert_eq!(toggled["lastCheckKey"], "seen");
    assert_eq!(toggled["activeThreadId"], "t");
    assert_eq!(toggled["lastError"], Value::Null);
    assert_eq!(toggled["reviewScope"], scope());

    let mut moved = input(true, false);
    moved["headBranch"] = json!("feat/y");
    let moved = host.save(&moved, None).expect("new branch");
    assert_eq!(moved["lastCheckKey"], Value::Null);
    assert_eq!(moved["activeThreadId"], "t");

    let mut unscoped = input(true, false);
    unscoped["prNumber"] = json!(8);
    assert_eq!(
        host.save(&unscoped, None),
        Err(crate::db::PR_WATCH_SCOPE_MISSING.to_owned())
    );
    let mut agentless = input(true, false);
    agentless["agentKind"] = Value::Null;
    assert!(host.save(&agentless, Some(&scope())).is_err());
}

#[test]
fn an_agent_sync_keeps_the_runtime_and_the_duplicate_pause() {
    let host = host(World::green());
    let mut first = input(true, false);
    first["config"] = json!({"model": "m", "runtimeVariant": "sdk"});
    host.save(&first, Some(&scope())).expect("save");
    let key = ("p".to_owned(), 7);
    host.svc
        .patch_pr_watch(&key, json!({"blockedReason": "duplicate-project-watches"}))
        .expect("pause");
    let sync = |model: &str| {
        host.svc
            .db
            .sync_pr_watch_agent("p", "codex", &json!({"model": model}), &host.svc.events)
            .expect("sync")
    };

    assert_eq!(sync("m"), 0);
    assert_eq!(sync("n"), 1);

    let watch = host.watch().expect("watch");
    assert_eq!(
        watch["config"],
        json!({"model": "n", "runtimeVariant": "sdk"})
    );
    assert_eq!(watch["blockedReason"], "duplicate-project-watches");
}

#[test]
fn a_scoped_save_is_checked_against_the_source_host() {
    let scoped = |watching: bool, number: i64| {
        let mut request = input(watching, false);
        request["prNumber"] = json!(number);
        request["reviewScope"] = scope();
        request
    };
    let host_ok = host(World::green());
    let saved = host_ok
        .svc
        .save_forge_pr_watch(&scoped(true, 7))
        .expect("save");
    assert_eq!(saved["reviewScope"], scope());
    assert_eq!(
        host_ok.svc.save_forge_pr_watch(&scoped(true, 8)),
        Err(WATCH_CHANGED.to_owned())
    );

    let mut fork = pull_request("SUCCESS", "CLEAN");
    fork["source"]["capabilities"]["autoFix"] = json!(false);
    let host_fork = host(World {
        pr: fork,
        ..World::green()
    });
    assert_eq!(
        host_fork.svc.save_forge_pr_watch(&scoped(true, 7)),
        Err(AUTO_FIX_UNAVAILABLE.to_owned())
    );
    assert_eq!(host_fork.watch(), None);
}

#[test]
fn a_merge_queue_ejection_records_error_instead_of_re_enqueueing() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mut pr = pull_request("SUCCESS", "CLEAN");
    pr["isMergeQueueEnabled"] = json!(true);
    pr["isInMergeQueue"] = json!(false);
    let pr_for_mock = pr.clone();
    let (svc, _lease, requests) = launching(dir.path(), move |method| {
        Ok(match method {
            "forgeGetPrForBranch" => pr_for_mock.clone(),
            "forgeGetPrDetails" => json!({
                "pr": pr_for_mock,
                "isMergeQueueEnabled": true,
                "isInMergeQueue": false,
                "mergeQueueRemoval": { "id": "rem1", "removedAt": AT, "reason": "checks-failed" },
                "details": {
                    "title": "Fix it", "baseBranch": "main", "headBranch": "feat/x",
                    "source": pr_for_mock["source"], "checks": check("SUCCESS", "COMPLETED"),
                    "reviews": [], "commits": [{"oid": "abc"}],
                    "mergeQueueRemoval": { "id": "rem1", "removedAt": AT, "reason": "checks-failed" }
                }
            }),
            "forgeGetPrReviewComments" => json!({"threads": []}),
            _ => json!({}),
        })
    });
    svc.db
        .upsert_project(
            &json!({
                "id": "p", "name": "P", "location": {"kind": "posix", "path": "/repo"},
                "createdAt": AT
            }),
            0,
            &svc.events,
        )
        .expect("project");
    let mut saved_input = input(false, true);
    saved_input["reviewScope"] = scope();
    svc.save_forge_pr_watch(&saved_input).expect("save");
    svc.patch_pr_watch(
        &("p".to_owned(), 7),
        json!({ "lastCheckKey": "forge-merge-v1:abc" }),
    )
    .expect("mark submitted");

    let watch = svc.db.pr_watch("p", 7).expect("watch");
    svc.check_watch(&watch).expect("check");
    let after = svc.db.pr_watch("p", 7).expect("watch after");
    assert!(
        after["lastError"]
            .as_str()
            .is_some_and(|s| s.contains("checks-failed")),
        "{after}"
    );
    assert!(
        requests
            .try_iter()
            .all(|(method, _)| method != "forgeMergePrAtHead")
    );
}

/// What the desktop is told, in order: each event's type and payload.
fn desktop_events(events: &Receiver<BusMessage>) -> Vec<(String, Value)> {
    events
        .try_iter()
        .filter_map(|message| {
            let BusMessage::Shared(_, event) = message else {
                return None;
            };
            let kind = event["type"].as_str()?;
            matches!(kind, "pr-watch-status" | "pr-watch-merged")
                .then(|| (kind.to_owned(), event["event"].clone()))
        })
        .collect()
}

#[test]
fn every_check_shows_the_desktop_the_pull_request_it_saw() {
    let host = host(World {
        checks: check("", "IN_PROGRESS"),
        pr: pull_request("PENDING", "BLOCKED"),
        ..World::green()
    });
    host.watch_for(true, false);
    let (_, events) = host.svc.events.subscribe_v3(true);

    host.pass();

    let seen = desktop_events(&events);
    assert_eq!(seen.len(), 1, "{seen:?}");
    let (kind, event) = &seen[0];
    assert_eq!(kind, "pr-watch-status");
    assert_eq!(event["projectId"], "p");
    assert_eq!(event["prNumber"], 7);
    assert_eq!(event["headBranch"], "feat/x");
    assert!(event.get("worktreePath").is_none(), "{event}");
    assert_eq!(event["pr"]["checksStatus"], "PENDING");
    assert_eq!(event["details"]["title"], "Fix it");
    assert!(
        !crate::ws_scoping::is_remotely_consumed_event_type(kind),
        "paired clients have no handler for it"
    );
}

#[test]
fn a_submitted_head_is_still_shown_without_its_details() {
    let mut world = World::green();
    world.state_after_merge = "open";
    let host = host(world);
    let mut watch = input(false, true);
    watch["worktreePath"] = json!("/wt/feat-x");
    host.save(&watch, Some(&scope())).expect("save watch");
    host.pass();
    let (_, events) = host.svc.events.subscribe_v3(true);

    host.pass();

    let seen = desktop_events(&events);
    assert_eq!(seen.len(), 1, "{seen:?}");
    assert_eq!(seen[0].1["worktreePath"], "/wt/feat-x");
    assert_eq!(seen[0].1["pr"]["state"], "open");
    assert!(seen[0].1.get("details").is_none());
}

#[test]
fn an_automatic_merge_shows_the_merged_pull_request_and_names_it() {
    let host = host(World::green());
    host.watch_for(false, true);
    let (_, events) = host.svc.events.subscribe_v3(true);

    host.pass();

    let seen = desktop_events(&events);
    let kinds: Vec<_> = seen.iter().map(|(kind, _)| kind.as_str()).collect();
    assert_eq!(
        kinds,
        ["pr-watch-status", "pr-watch-status", "pr-watch-merged"]
    );
    assert_eq!(seen[0].1["pr"]["state"], "open");
    assert_eq!(seen[1].1["pr"]["state"], "merged");
    assert_eq!(seen[2].1, json!({"projectId": "p", "prNumber": 7}));
}

#[test]
fn paired_clients_read_a_watched_merge_from_the_git_model() {
    let host = host(World::green());
    host.watch_for(false, true);

    host.pass();

    let model = host.svc.events.git_snapshot();
    let states: Vec<_> = model["pullRequests"]
        .as_object()
        .expect("pull requests")
        .values()
        .collect();
    assert_eq!(states.len(), 1, "{model}");
    assert_eq!(states[0]["ref"]["prNumber"], 7);
    assert_eq!(states[0]["data"]["state"], "merged");
    let aliases = model["pullRequestKeyByBranch"]
        .as_object()
        .expect("branches");
    assert_eq!(aliases.len(), 1);
    assert!(crate::ws_scoping::is_remotely_consumed_event_type(
        "remote-git-state"
    ));
}

#[test]
fn a_pull_request_merged_elsewhere_is_shown_before_its_watch_goes() {
    let mut world = World::green();
    world.pr["state"] = json!("merged");
    let host = host(world);
    host.watch_for(true, false);
    let (_, events) = host.svc.events.subscribe_v3(true);

    host.pass();

    let seen = desktop_events(&events);
    assert_eq!(seen.len(), 1, "{seen:?}");
    assert_eq!(seen[0].1["pr"]["state"], "merged");
    assert_eq!(host.watch(), None);
}
