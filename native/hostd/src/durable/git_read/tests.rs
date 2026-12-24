#![allow(clippy::expect_used, clippy::unwrap_used, clippy::indexing_slicing)]

use std::sync::mpsc::{Receiver, Sender, channel};

use super::*;
use crate::durable::schedule_launch::tests::launching;
use crate::events::git_key;

const AT: &str = "2026-01-01T00:00:00.000Z";
const WORKTREE: &str = "/wt/feat";

/// Says when a fetch runs and holds it until the other end of `held` is dropped.
#[derive(Clone)]
struct SlowRemote {
    started: Sender<()>,
    held: Arc<Mutex<Receiver<()>>>,
}

/// What git and the forge answer; tests change it between reads.
#[derive(Clone)]
struct World {
    pr: Value,
    blocked: bool,
    fetch: Option<SlowRemote>,
}

struct Host {
    svc: Arc<DurableServices>,
    world: Arc<Mutex<World>>,
    requests: Receiver<(String, Value)>,
    _lease: crate::ownership::OwnerLease,
    _dir: tempfile::TempDir,
}

fn pull_request(state: &str) -> Value {
    json!({"number": 7, "state": state, "title": "Add it", "url": "https://forge/o/r/pull/7",
        "baseBranch": "main", "isDraft": false, "updatedAt": AT})
}

fn thread_in(checkout: &str) -> Value {
    json!({
        "id": "t", "projectId": "p", "title": "T", "agentKind": "codex",
        "config": {}, "status": "inactive", "attention": "none",
        "canResumeWithConfig": false, "archived": false, "done": false,
        "starred": false, "presentationMode": "gui", "worktreePath": checkout,
        "createdAt": AT, "updatedAt": AT
    })
}

fn host() -> Host {
    let dir = tempfile::tempdir().expect("tempdir");
    let world = Arc::new(Mutex::new(World {
        pr: pull_request("open"),
        blocked: false,
        fetch: None,
    }));
    let replies = Arc::clone(&world);
    let (svc, lease, requests) = launching(dir.path(), move |method| {
        let world = lock_unpoisoned(&replies).clone();
        if method == "gitFetch"
            && let Some(remote) = &world.fetch
        {
            let _ = remote.started.send(());
            let _ = lock_unpoisoned(&remote.held).recv();
        }
        let status = json!({"isRepo": true, "branch": "feat/x", "tracking": "origin/feat/x",
            "ahead": 1, "behind": 0});
        Ok(match method {
            "gitProjectSnapshot" => json!({
                "status": status, "branches": {"current": "feat/x", "local": [], "remote": []},
                "worktrees": [], "ghAvailable": true
            }),
            "getGitStatus" => status,
            "gitGetWorktreeSourceBranch" => {
                json!({"sourceBranch": "main", "commitsAhead": 1, "sourceAhead": 0})
            }
            "ghPollPullRequests" if world.blocked => json!({"status": "blocked", "problem": {
                "kind": "authentication", "executionHost": "localhost", "retryAt": AT
            }}),
            "ghPollPullRequests" => json!({"status": "ready", "prs": {"feat/x": world.pr},
                "pullRequests": [{"pr": world.pr, "headBranch": "feat/x"}],
                "viewerLogin": "me"}),
            "ghGetPrDetails" => json!({"pr": world.pr, "details": {"title": "Add it"}}),
            "ghGetPrFiles" => json!({"files": [{"path": "a.rs"}]}),
            "ghGetPrDiff" => json!({"diff": "+a"}),
            "ghGetPrReviewComments" => json!({"threads": []}),
            "gitListWorktrees" => json!({"worktrees": [
                {"path": "/repo", "branch": "main", "isMain": true},
                {"path": "/wt/moved", "branch": "feat/x", "isMain": false},
            ]}),
            "gitReconcileTrackingRef" => {
                json!({"changed": false, "reason": "not-fast-forward"})
            }
            _ => Value::Null,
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
    svc.db
        .upsert_thread(&thread_in(WORKTREE), 0, &svc.events)
        .expect("thread");
    Host {
        svc,
        world,
        requests,
        _lease: lease,
        _dir: dir,
    }
}

fn interest(path: Option<&str>) -> Value {
    let mut interest = json!({"kind": "target", "projectId": "p", "includePrDetails": true});
    if let Some(path) = path {
        interest["worktreePath"] = json!(path);
    }
    interest
}

impl Host {
    /// What the workers would do at `now`.
    fn work(&self, now: u64) {
        self.svc.advance_git_read(now);
        while self.svc.run_git_work(now) {}
    }

    /// The methods called since the last look.
    fn calls(&self) -> Vec<(String, Value)> {
        self.requests.try_iter().collect()
    }

    fn record(&self, interests: &[Value]) {
        self.svc
            .events
            .record_git_interests("c", interests.to_vec());
        self.svc.observe_git_interests(interests);
    }

    fn entry(&self, section: &str, kind: &str, parts: &[&str]) -> Value {
        let host = self.svc.git_host_id();
        let parts: Vec<&str> = std::iter::once(host).chain(parts.iter().copied()).collect();
        self.svc.events.git_snapshot()[section][git_key(kind, &parts)].clone()
    }
}

fn count(calls: &[(String, Value)], method: &str) -> usize {
    calls.iter().filter(|(name, _)| name == method).count()
}

#[test]
fn a_declared_interest_reaches_clients_through_the_started_host() {
    let host = host();
    let (send, patches) = std::sync::mpsc::channel();
    let send = Mutex::new(send);
    let sink: V3LiveSink = Arc::new(move |message, _| {
        if let BusMessage::Shared(_, event) = message
            && event["type"] == "remote-git-state"
        {
            let _ = lock_unpoisoned(&send).send(event["patch"].clone());
        }
    });
    host.svc
        .events
        .subscribe_v3_sink_and_plan(false, None, None, None, sink);
    host.svc.start_background_loops().expect("start");
    host.svc
        .events
        .record_git_interests("c", vec![interest(Some(WORKTREE))]);

    loop {
        let patch = patches
            .recv_timeout(Duration::from_secs(10))
            .expect("a patch with the pull request");
        if patch["pullRequests"].is_object() {
            break;
        }
    }
    let target = host.entry("targets", "target", &["p", WORKTREE]);
    assert_eq!(target["status"]["branch"], "feat/x");
    assert_eq!(target["sourceInfo"]["sourceBranch"], "main");
    let key = target["pullRequestKey"].as_str().expect("linked");
    let pr = host.svc.events.git_snapshot()["pullRequests"][key].clone();
    assert_eq!(pr["data"]["state"], "open");
    assert_eq!(pr["details"]["title"], "Add it");
    host.svc.shutdown();
}

#[test]
fn polls_every_interval_and_fetches_less_often() {
    let host = host();
    host.record(&[interest(None)]);
    host.work(0);
    let calls = host.calls();
    let fetch = calls.iter().find(|(name, _)| name == "gitFetch");
    let fetch = &fetch.expect("fetch").1;
    assert_eq!(fetch["prune"], true);
    assert_eq!(fetch["background"], true);
    assert_eq!(count(&calls, "ghPollPullRequests"), 1);
    let project = host.entry("projects", "project", &["p"]);
    assert_eq!(project["ghAvailable"], true);
    assert_eq!(project["branches"]["current"], "feat/x");
    assert!(host.entry("targets", "target", &["p", ""])["pullRequestKey"].is_string());

    host.work(POLL_MS - 1);
    assert!(host.calls().is_empty());
    host.work(POLL_MS);
    let calls = host.calls();
    assert_eq!(count(&calls, "gitProjectSnapshot"), 1);
    assert_eq!(count(&calls, "gitFetch"), 0);
    host.work(FETCH_MS);
    assert_eq!(count(&host.calls(), "gitFetch"), 1);

    // Nothing is read once nobody is interested.
    host.svc.events.unsubscribe("c");
    host.work(FETCH_MS + POLL_MS);
    host.work(FETCH_MS * 2);
    assert!(host.calls().is_empty());
}

#[test]
fn a_finished_turn_reads_its_checkout_without_any_interest() {
    let host = host();
    let state = |status| json!({"type": "thread-state", "threadId": "t", "status": status});
    host.svc.observe_git_turn(&state("working"), 0);
    host.svc.observe_git_turn(&state("idle"), 1_000);
    host.work(5_999);
    assert!(host.calls().is_empty());
    host.work(6_000);
    let calls = host.calls();
    assert_eq!(count(&calls, "gitFetch"), 1);
    assert_eq!(count(&calls, "ghPollPullRequests"), 1);
    assert!(host.entry("targets", "target", &["p", WORKTREE])["pullRequestKey"].is_string());
    host.work(60_000);
    assert!(host.calls().is_empty());
}

#[test]
fn a_path_the_host_does_not_know_is_never_read() {
    let host = host();
    host.record(&[interest(Some("/elsewhere"))]);
    host.work(0);
    let calls = host.calls();
    assert_eq!(count(&calls, "gitGetWorktreeSourceBranch"), 0);
    assert!(
        calls
            .iter()
            .all(|(_, payload)| payload["projectLocation"]["path"] != "/elsewhere")
    );
    assert!(
        host.entry("targets", "target", &["p", "/elsewhere"])
            .is_null()
    );
}

#[test]
fn a_merged_pull_request_stays_merged_and_a_blocked_poll_keeps_it() {
    let host = host();
    host.record(&[interest(Some(WORKTREE))]);
    let merged = |host: &Host| {
        let key = host.entry("targets", "target", &["p", WORKTREE])["pullRequestKey"].clone();
        let key = key.as_str().expect("linked").to_owned();
        host.svc.events.git_snapshot()["pullRequests"][key]["data"]["state"] == "merged"
    };
    lock_unpoisoned(&host.world).pr = pull_request("merged");
    host.work(0);
    assert!(merged(&host));
    lock_unpoisoned(&host.world).pr = pull_request("open");
    host.work(POLL_MS);
    assert!(merged(&host));
    lock_unpoisoned(&host.world).blocked = true;
    host.work(POLL_MS * 2);
    assert!(merged(&host));
    let project = host.entry("projects", "project", &["p"]);
    assert_eq!(project["githubPollingProblem"]["kind"], "authentication");
}

#[test]
fn a_project_list_is_published_without_fetching() {
    let host = host();
    host.record(&[json!({"kind": "project-pull-requests", "projectId": "p"})]);
    host.work(0);
    assert_eq!(count(&host.calls(), "gitFetch"), 0);
    let list = host.entry("projectPullRequestLists", "project", &["p"]);
    assert_eq!(list["viewerLogin"], "me");
    let key = list["pullRequestKeys"][0]
        .as_str()
        .expect("listed")
        .to_owned();
    let snapshot = host.svc.events.git_snapshot();
    assert_eq!(snapshot["pullRequests"][&key]["data"]["number"], 7);
    let alias = host.entry("pullRequestKeyByBranch", "pr-branch", &["p", "feat/x"]);
    assert_eq!(alias, json!(key));
}

#[test]
fn a_review_bundle_lasts_as_long_as_somebody_has_it_open() {
    let host = host();
    host.record(&[
        json!({"kind": "pull-request", "projectId": "p", "prNumber": 7,
        "includeReviewBundle": true}),
    ]);
    host.work(0);
    let key = git_key("pr", &[host.svc.git_host_id(), "p", "7"]);
    let held = || {
        host.svc
            .events
            .read_git(|model| model.entry("pullRequests", &key).cloned())
            .expect("pull request")
    };
    assert_eq!(held()["diff"], "+a");
    assert_eq!(held()["files"][0]["path"], "a.rs");
    assert!(held()["reviewThreads"].is_array());
    assert_eq!(held()["details"]["title"], "Add it");
    // Bodies never ride along with a snapshot.
    assert!(host.svc.events.git_snapshot()["pullRequests"][&key]["diff"].is_null());

    host.svc.events.unsubscribe("c");
    host.work(POLL_MS);
    assert!(held().get("diff").is_none());
    assert!(held()["freshness"].get("files").is_none());
    assert_eq!(held()["details"]["title"], "Add it");
}

const LATER: u64 = 10_000_000;

#[test]
fn thread_summaries_follow_the_model_the_desktop_window_and_the_threads() {
    let host = host();
    let (send, published) = std::sync::mpsc::channel();
    let send = Mutex::new(send);
    let sink: V3LiveSink = Arc::new(move |message, _| {
        if let BusMessage::Shared(_, event) = message
            && event["type"] == "remote-git-summaries"
        {
            let _ = lock_unpoisoned(&send).send(event["summaries"].clone());
        }
    });
    host.svc
        .events
        .subscribe_v3_sink_and_plan(false, None, None, None, sink);
    let thread = |id: &str, archived: bool| {
        host.svc
            .db
            .upsert_thread(
                &json!({
                    "id": id, "projectId": "p", "title": id, "agentKind": "codex",
                    "config": {}, "status": "inactive", "attention": "none",
                    "canResumeWithConfig": false, "archived": archived, "done": false,
                    "starred": false, "presentationMode": "gui",
                    "worktreePath": "/wt/other", "createdAt": AT, "updatedAt": AT
                }),
                0,
                &host.svc.events,
            )
            .expect("thread");
    };
    thread("u", false);
    host.svc.watch_git_read();
    let next = || {
        host.svc.publish_due_git_summaries(LATER);
        published.try_iter().last()
    };

    host.record(&[interest(Some(WORKTREE))]);
    host.work(0);
    let summaries = next().expect("published");
    assert_eq!(
        summaries,
        json!({"t": {
            "isRepo": true, "branch": "feat/x", "ahead": 1, "behind": 0,
            "totalInsertions": 0, "totalDeletions": 0,
            "pr": {"number": 7, "state": "open", "title": "Add it", "isDraft": false,
                "url": "https://forge/o/r/pull/7"}
        }})
    );

    // The host's own reading wins; the window covers what the host has not read.
    let pushed = json!({"t": {"branch": "stale"}, "u": {"branch": "pushed"},
        "gone": {"branch": "deleted"}});
    host.svc.events.set_git_supplemental(Some(&pushed));
    let summaries = next().expect("published");
    assert_eq!(summaries["t"]["branch"], "feat/x");
    assert_eq!(summaries["u"]["branch"], "pushed");
    assert!(summaries.get("gone").is_none());
    assert_eq!(
        host.svc.events.git_summaries_for(&["t", "u"])["u"]["branch"],
        "pushed"
    );
    assert!(next().is_none(), "nothing changed");

    host.svc.events.set_git_supplemental(None);
    assert!(next().expect("published").get("u").is_none());

    thread("t", true);
    host.svc
        .events
        .publish(json!({"type": "remote-threads-changed", "threadIds": ["t"]}));
    assert_eq!(next().expect("published"), json!({}));
}

#[test]
fn a_merge_seen_by_a_poll_finishes_the_checkouts_threads() {
    let host = host();
    let done = || {
        let thread = host.svc.db.execute_op("read_thread", &json!({ "id": "t" }));
        thread.expect("thread")["done"] == true
    };
    host.record(&[interest(Some(WORKTREE))]);
    host.work(0);
    host.work(1);
    assert!(!done());

    lock_unpoisoned(&host.world).pr = pull_request("merged");
    host.work(POLL_MS);
    host.calls();
    host.work(POLL_MS + 1);
    assert!(done());
    // The base checkout is looked at, and read again after it.
    let calls = host.calls();
    assert!(
        calls
            .iter()
            .any(|(name, payload)| name == "getGitStatus" && payload["detail"] == "summary")
    );
    assert_eq!(count(&calls, "gitProjectSnapshot"), 1);
}

#[test]
fn a_pull_request_first_seen_merged_finishes_nothing() {
    let host = host();
    lock_unpoisoned(&host.world).pr = pull_request("merged");
    host.record(&[interest(Some(WORKTREE))]);
    host.work(0);
    host.work(1);
    let thread = host.svc.db.execute_op("read_thread", &json!({ "id": "t" }));
    assert_ne!(thread.expect("thread")["done"], true);
}

#[test]
fn an_agents_forge_change_rereads_the_checkout_and_the_project_list() {
    let host = host();
    host.svc.watch_git_read();
    host.svc.events.publish(json!({
        "type": "remote-forge-activity", "projectId": "p", "threadId": "t",
        "worktreePath": WORKTREE, "action": "push"
    }));
    host.work(0);

    let calls = host.calls();
    assert_eq!(count(&calls, "getGitStatus"), 1);
    assert_eq!(count(&calls, "gitFetch"), 0);
    let target = host.entry("targets", "target", &["p", WORKTREE]);
    assert!(target["pullRequestKey"].is_string());
    let list = host.entry("projectPullRequestLists", "project", &["p"]);
    assert_eq!(list["viewerLogin"], "me");
}

#[test]
fn a_fresh_poll_repairs_the_tracking_ref_and_a_refusal_waits() {
    let host = host();
    let mut pr = pull_request("open");
    pr["source"] = json!({"host": "https://forge", "repository": "o/r", "remote": "origin"});
    pr["headSha"] = json!("0123456789abcdef0123456789abcdef01234567");
    pr["isCrossRepository"] = json!(false);
    lock_unpoisoned(&host.world).pr = pr;
    host.record(&[interest(Some(WORKTREE))]);
    host.work(0);

    let calls = host.calls();
    assert_eq!(count(&calls, "gitReconcileTrackingRef"), 1);
    let (_, payload) = calls
        .iter()
        .find(|(name, _)| name == "gitReconcileTrackingRef")
        .expect("reconcile");
    assert_eq!(payload["mode"], "pull-request");
    assert_eq!(payload["branch"], "feat/x");
    assert_eq!(payload["remote"], "origin");
    assert_eq!(payload["projectLocation"]["path"], WORKTREE);
    assert_eq!(payload["repository"]["repository"], "o/r");

    // The same inputs would be refused again.
    let worktree_repairs = |host: &Host| {
        host.calls()
            .iter()
            .filter(|(name, payload)| {
                name == "gitReconcileTrackingRef" && payload["projectLocation"]["path"] == WORKTREE
            })
            .count()
    };
    host.work(POLL_MS);
    assert_eq!(worktree_repairs(&host), 0);
    host.work(31 * 60_000);
    assert_eq!(worktree_repairs(&host), 1);
}

#[test]
fn a_worktree_interest_lists_worktrees_and_follows_a_moved_one() {
    let host = host();
    let mut thread = host
        .svc
        .db
        .execute_op("read_thread", &json!({"id": "t"}))
        .expect("thread");
    thread["worktreeBranch"] = json!("feat/x");
    host.svc
        .db
        .upsert_thread(&thread, 0, &host.svc.events)
        .expect("branch");
    host.record(&[interest(Some(WORKTREE))]);
    host.work(0);

    assert_eq!(count(&host.calls(), "gitListWorktrees"), 1);
    let project = host.entry("projects", "project", &["p"]);
    assert_eq!(project["worktrees"][1]["path"], "/wt/moved");
    let moved = host
        .svc
        .db
        .execute_op("read_thread", &json!({"id": "t"}))
        .expect("thread");
    assert_eq!(moved["worktreePath"], "/wt/moved");
}

#[test]
fn the_startup_warm_up_reads_recent_checkouts() {
    let host = host();
    host.svc.prewarm_git_checkouts(|_| true);
    host.work(0);
    let calls = host.calls();
    assert_eq!(count(&calls, "gitFetch"), 1);
    assert!(
        calls.iter().any(|(name, payload)| name == "getGitStatus"
            && payload["projectLocation"]["path"] == WORKTREE)
    );
    assert_eq!(count(&calls, "ghGetPrDetails"), 1);
}

#[test]
fn a_worker_runs_the_startup_warm_up_once() {
    let host = host();
    let checkout = host._dir.path().to_string_lossy().into_owned();
    host.svc
        .db
        .upsert_thread(&thread_in(&checkout), 0, &host.svc.events)
        .expect("thread");
    host.svc.prewarm_git_read();
    // The caller opens its listener next, so it neither reads the catalog nor
    // probes a folder.
    assert!(lock_unpoisoned(&host.svc.git_read.state).queue.is_empty());
    host.work(0);
    assert_eq!(count(&host.calls(), "gitFetch"), 1);

    host.svc.prewarm_git_read();
    host.work(0);
    assert!(host.calls().is_empty());
}

#[test]
fn the_startup_warm_up_leaves_checkouts_that_are_gone_alone() {
    let host = host();
    host.svc.prewarm_git_read();
    host.work(0);
    assert!(host.calls().is_empty());
}

#[test]
fn a_stopping_host_does_not_wait_for_a_slow_remote() {
    let host = host();
    let (started, fetching) = channel();
    let (release, held) = channel();
    lock_unpoisoned(&host.world).fetch = Some(SlowRemote {
        started,
        held: Arc::new(Mutex::new(held)),
    });
    spawn_git_read(&host.svc).expect("workers");
    host.svc
        .events
        .record_git_interests("c", vec![interest(None)]);
    fetching
        .recv_timeout(Duration::from_secs(10))
        .expect("a running fetch");

    // Returns although the remote has not answered.
    host.svc.shutdown();
    assert!(host.calls().is_empty());

    drop(release);
    let read = &host.svc.git_read;
    let (state, waited) = read
        .wake
        .wait_timeout_while(
            lock_unpoisoned(&read.state),
            Duration::from_secs(10),
            |state| state.workers > 0,
        )
        .expect("state");
    assert!(!waited.timed_out());
    drop(state);
    // The late answer led to nothing.
    let calls: Vec<_> = host.calls().into_iter().map(|(name, _)| name).collect();
    assert_eq!(calls, ["gitFetch"]);
}

#[test]
fn a_failed_git_call_is_remembered_and_reported_without_credentials() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (svc, _lease, _requests) = launching(dir.path(), |_| {
        Err("fatal: unable to access 'https://me:hunter2@forge.test/o/r.git?token=abc'")
    });
    svc.db
        .upsert_project(
            &json!({"id": "p", "name": "P",
                "location": {"kind": "posix", "path": "/repo"}, "createdAt": AT}),
            0,
            &svc.events,
        )
        .expect("project");

    for method in ["gitFetch", "gitListWorktrees", "getGitStatus", "gitPull"] {
        assert_eq!(
            svc.source_call(method, json!({})).expect_err(method),
            "fatal: unable to access '<url>"
        );
    }
    svc.events.record_git_interests("c", vec![interest(None)]);
    svc.observe_git_interests(&[interest(None)]);
    svc.advance_git_read(0);
    while svc.run_git_work(0) {}

    let remembered = lock_unpoisoned(&svc.git_read.state)
        .fetch_errors
        .get("p")
        .cloned();
    assert_eq!(
        remembered.as_deref(),
        Some("fatal: unable to access '<url>")
    );
}
