#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::sync::mpsc::Receiver;

use super::*;
use crate::durable::tests::{bridge_of, shared_state};
use crate::durable::{DurableServices, launching};
use crate::ownership::OwnerLease;

const AT: &str = "2026-01-01T00:00:00.000Z";

struct Host {
    server: AppControlsMcpServer,
    requests: Receiver<(String, Value)>,
    durable: Arc<DurableServices>,
    _lease: OwnerLease,
    _dir: tempfile::TempDir,
}

/// A host with one project, a thread in one of its worktrees, and a fake
/// supervisor.
fn host(reply: impl FnMut(&str) -> Result<Value, &'static str> + Send + 'static) -> Host {
    let dir = tempfile::tempdir().expect("tempdir");
    let mut reply = reply;
    let (durable, lease, requests) = launching(dir.path(), move |method| match method {
        "gitListWorktrees" => Ok(json!({"worktrees": [
            {"path": "/repo", "branch": "main"},
            {"path": "/trees/feature", "branch": "feature"},
        ]})),
        other => reply(other),
    });
    let (db, events) = shared_state(&durable);
    db.upsert_project(
        &json!({"id": "p", "name": "P", "location": {"kind": "posix", "path": "/repo"},
            "ghAccount": {"host": "github.com", "login": "owner"}, "createdAt": AT}),
        0,
        &events,
    )
    .expect("project");
    db.upsert_thread(
        &json!({
            "id": "t", "projectId": "p", "title": "Work", "agentKind": "codex",
            "worktreePath": "/trees/feature", "config": {}, "status": "inactive",
            "attention": "none", "canResumeWithConfig": true, "archived": false,
            "done": false, "starred": false, "presentationMode": "gui",
            "createdAt": AT, "updatedAt": AT
        }),
        0,
        &events,
    )
    .expect("thread");
    let server = AppControlsMcpServer::new(
        "token".to_owned(),
        "1.0.0".to_owned(),
        db,
        events,
        Arc::new(
            crate::settings_authority::SettingsAuthority::open(dir.path()).expect("authority"),
        ),
        bridge_of(&durable),
    )
    .with_durable(&durable);
    Host {
        server,
        requests,
        durable,
        _lease: lease,
        _dir: dir,
    }
}

impl Host {
    fn call(&self, name: &str, args: Value) -> Result<Value, String> {
        let identity = McpThreadIdentity {
            thread_id: Some("t".to_owned()),
            ..Default::default()
        };
        self.server.dispatch_tool(name, &args, &identity)
    }

    /// Source-host calls made so far.
    fn sent(&self) -> Vec<(String, Value)> {
        self.requests
            .try_iter()
            .filter(|(method, _)| method != "gitListWorktrees")
            .collect()
    }
}

fn details(state: &str) -> Value {
    json!({
        "details": {"headBranch": "feature"},
        "pr": {"number": 7, "state": state, "headSha": "abc"},
    })
}

fn account() -> Value {
    json!({"forge": "github", "host": "https://github.com", "login": "me"})
}

#[test]
fn pull_request_tools_default_to_the_callers_checkout_and_keep_their_scope() {
    let host = host(|method| {
        Ok(match method {
            "forgeCreatePr" => json!({"number": 7}),
            "forgeGetPrDetails" => details("open"),
            _ => json!({}),
        })
    });

    host.call(
        "review_create_pr",
        json!({"branch": "feature", "baseBranch": "main", "title": "T", "body": "B",
            "forgeAccount": account(), "forgeRepository": "o/r"}),
    )
    .expect("create");
    let sent = host.sent();
    assert_eq!(sent[0].0, "forgeCreatePr");
    assert_eq!(sent[0].1["projectLocation"]["path"], "/trees/feature");
    assert_eq!(sent[0].1["forgeAccount"], account());
    assert_eq!(sent[0].1["forgeRepository"], "o/r");
    assert_eq!(sent[1].0, "forgeGetPrDetails");
    assert_eq!(sent[1].1["forgeRepository"], "o/r");

    // Tools that only name a pull request run at the project root.
    host.call("gh_get_pr", json!({"prNumber": 7})).expect("get");
    assert_eq!(host.sent()[0].1["projectLocation"]["path"], "/repo");

    // The plain names never take a caller-chosen account.
    let error = host
        .call(
            "gh_pr_comment",
            json!({"prNumber": 7, "body": "B", "forgeAccount": account()}),
        )
        .expect_err("scope refused");
    assert_eq!(
        error,
        "arguments.forgeAccount is not a recognized argument."
    );
}

#[test]
fn a_mistyped_guard_or_foreign_worktree_is_refused_before_any_source_host_call() {
    let host = host(|_| Ok(json!({})));
    for args in [
        json!({"prNumber": 7, "expectedHeadSha": 12}),
        json!({"prNumber": 7, "expectedHeadSha": "abc"}),
        json!({"prNumber": 7, "expectedHeadSHA": "a".repeat(40)}),
    ] {
        host.call("gh_merge_pr", args).expect_err("refused");
    }
    let error = host
        .call(
            "gh_attach_pr_files",
            json!({"prNumber": 7, "worktreePath": "/elsewhere",
                "attachments": [{"path": "shot.png"}]}),
        )
        .expect_err("outside the project");
    assert!(error.starts_with("No worktree found at /elsewhere."));
    assert!(host.sent().is_empty());
}

#[test]
fn a_merge_through_app_controls_finishes_the_worktree_after_the_turn_without_polling() {
    let mut merged = false;
    let host = host(move |method| {
        Ok(match method {
            "forgeCreatePr" => json!({"number": 7}),
            "forgeMergePr" => {
                merged = true;
                Value::Null
            }
            "forgeGetPrDetails" => {
                let mut result = details(if merged { "merged" } else { "open" });
                result["pr"]["source"] = json!({"repository": "o/r"});
                result["pr"]["url"] = json!("https://github.com/o/r/pull/7");
                result
            }
            _ => json!({}),
        })
    });
    let db = &host.server.db;
    let events = &host.server.events;
    let thread = || {
        db.execute_op("read_thread", &json!({"id": "t"}))
            .expect("thread")
    };
    let mut active = thread();
    active["status"] = json!("working");
    db.upsert_thread(&active, 0, events).expect("working");
    host.call(
        "gh_create_pr",
        json!({"branch": "feature", "baseBranch": "main", "title": "T", "body": "B"}),
    )
    .expect("create");
    assert_eq!(thread()["prNumber"], 7);
    let snapshot = events.git_snapshot();
    let key = snapshot["pullRequests"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .expect("observed PR");
    assert_eq!(snapshot["pullRequests"][key]["data"]["state"], "open");
    host.durable.start_background_loops().expect("start");
    host.call("gh_merge_pr", json!({"prNumber": 7}))
        .expect("merge");
    assert_eq!(
        events.git_snapshot()["pullRequests"][key]["data"]["state"],
        "merged"
    );
    host.call("gh_get_pr", json!({"prNumber": 7}))
        .expect("read back");
    let wait_for = |name| loop {
        let (method, _) = host
            .requests
            .recv_timeout(Duration::from_secs(10))
            .expect("host action");
        if method == name {
            break;
        }
    };
    // The base checkout refresh follows the merge worker's pass over the threads.
    wait_for("gitProjectSnapshot");
    assert_eq!(thread()["done"], false);
    events.publish(json!({"type": "thread-state", "threadId": "t", "status": "idle"}));
    wait_for("closeThread");
    assert_eq!(thread()["done"], true);
    host.durable.shutdown();
}

#[test]
fn a_worktree_pr_and_a_project_pr_with_the_same_number_do_not_form_a_merge() {
    let mut created = true;
    let host = host(move |method| {
        Ok(match method {
            "forgeCreatePr" => {
                json!({"number": 7, "state": "open", "source": {"repository": "fork/r"}})
            }
            "forgeGetPrDetails" => {
                let mut result = details(if created { "open" } else { "merged" });
                result["pr"]["source"]["repository"] =
                    json!(if created { "fork/r" } else { "o/r" });
                created = false;
                result
            }
            _ => json!({}),
        })
    });
    host.call(
        "gh_create_pr",
        json!({"branch": "feature", "baseBranch": "main", "title": "T", "body": "B"}),
    )
    .expect("create");
    host.call("gh_get_pr", json!({"prNumber": 7}))
        .expect("read");
    assert!(host.server.events.take_merged_pulls().is_empty());
}

#[test]
fn review_reads_link_the_newest_local_pull_request_on_a_reused_branch() {
    let mut reads = [6, 7, 6, 8].into_iter();
    let host = host(move |method| {
        assert_eq!(method, "forgeGetPrDetails");
        let number = reads.next().expect("requested PR");
        let mut result = details("open");
        result["pr"]["number"] = json!(number);
        result["pr"]["isCrossRepository"] = json!(number == 8);
        Ok(result)
    });
    for number in [6, 7, 6, 8] {
        host.call("gh_get_pr", json!({"prNumber": number}))
            .expect("read");
    }
    let snapshot = host.server.events.git_snapshot();
    let aliases = snapshot["pullRequestKeyByBranch"].as_object().unwrap();
    assert_eq!(aliases.len(), 1);
    let key = aliases.values().next().unwrap().as_str().unwrap();
    assert_eq!(snapshot["pullRequests"][key]["ref"]["prNumber"], 7);
}

#[test]
fn merges_pick_the_guarded_and_auto_merge_commands() {
    let host = host(|method| {
        Ok(match method {
            "forgeGetPrDetails" => details("merged"),
            _ => Value::Null,
        })
    });
    let sha = "a".repeat(40);

    let merged = host
        .call(
            "gh_merge_pr",
            json!({"prNumber": 7, "expectedHeadSha": sha}),
        )
        .expect("merge");
    assert_eq!(merged["merged"], true);
    assert!(host.server.events.take_merged_pulls().is_empty());
    let sent = host.sent();
    assert_eq!(sent[0].0, "forgeMergePrAtHead");
    assert_eq!(sent[0].1["expectedHeadSha"], sha.as_str());
    assert_eq!(sent[0].1["method"], "squash");
    assert_eq!(sent[0].1["admin"], false);

    host.call(
        "gh_merge_pr",
        json!({"prNumber": 7, "auto": "enable", "method": "rebase"}),
    )
    .expect("auto merge");
    let sent = host.sent();
    assert_eq!(sent[0].0, "forgeSetPrAutoMerge");
    assert_eq!(sent[0].1["enabled"], true);
    assert_eq!(sent[0].1["method"], "rebase");
}

#[test]
fn gateway_creation_refreshes_the_selected_checkout_even_if_readback_fails() {
    let host = host(|method| match method {
        "forgeCreatePr" => Ok(json!({"number": 7, "state": "open"})),
        "forgeGetPrDetails" => Err("unavailable"),
        _ => Err("unexpected call"),
    });
    let (_, events) = host.server.events.subscribe_v3(false);
    let result = host
        .call(
            "poracode_run",
            json!({"operation": "gh_create_pr", "params": {
                "projectId": "p", "worktreePath": "/trees/feature",
                "branch": "feature", "baseBranch": "main", "title": "T", "body": "B"
            }}),
        )
        .expect("create");
    assert!(result["syncWarning"].is_string());
    assert!(host.server.events.read_git(|model| {
        model
            .section("pullRequests")
            .any(|(_, entry)| entry["data"]["number"] == 7 && entry["data"]["state"] == "open")
    }));
    let activities: Vec<_> = events
        .try_iter()
        .filter_map(|message| match message {
            crate::events::BusMessage::Shared(_, event)
                if event["type"] == "remote-forge-activity" =>
            {
                Some(event)
            }
            _ => None,
        })
        .collect();
    assert_eq!(activities.len(), 1);
    assert_eq!(
        *activities[0],
        json!({
            "type": "remote-forge-activity", "action": "create", "threadId": "t",
            "projectId": "p", "worktreePath": "/trees/feature", "branch": "feature"
        })
    );
}

#[test]
fn a_pull_request_without_a_base_uses_the_worktree_source_and_keeps_upload_failures() {
    let host = host(|method| {
        Ok(match method {
            "gitGetWorktreeSourceBranch" => json!({"sourceBranch": "origin/release/2"}),
            "gitListBranches" => json!({"branches": [
                {"name": "release/2", "isRemote": true, "remote": "origin"},
            ]}),
            "forgeCreatePr" => json!({"number": 7}),
            "forgeAttachPrFiles" => return Err("upload refused"),
            _ => details("open"),
        })
    });
    let created = host
        .call(
            "gh_create_pr",
            json!({"branch": "feature", "title": "T", "body": "",
                "attachments": [{"path": "shot.png"}]}),
        )
        .expect("create");

    assert_eq!(created["created"], true);
    let warning = created["attachmentWarning"].as_str().unwrap();
    assert!(warning.contains("gh_attach_pr_files") && warning.contains("upload refused"));
    let create = host
        .sent()
        .into_iter()
        .find(|(method, _)| method == "forgeCreatePr")
        .unwrap();
    assert_eq!(create.1["baseBranch"], "release/2");
}

#[test]
fn waiting_reads_until_the_checks_and_the_merge_queue_settle() {
    let mut check_reads = 0;
    let mut detail_reads = 0;
    let host = host(move |method| {
        Ok(match method {
            "forgeGetPrChecks" => {
                check_reads += 1;
                let state = if check_reads < 3 {
                    "IN_PROGRESS"
                } else {
                    "COMPLETED"
                };
                json!({"checks": [{"state": state, "conclusion": "SUCCESS"}]})
            }
            _ => {
                detail_reads += 1;
                let mut result = details(if detail_reads < 4 { "open" } else { "merged" });
                result["isMergeQueueEnabled"] = json!(true);
                result["isInMergeQueue"] = json!(true);
                result
            }
        })
    });

    let result = host
        .call(
            "gh_get_pr",
            json!({"prNumber": 7, "waitForChecks": true, "waitForMergeQueue": true}),
        )
        .expect("waited");

    assert_eq!(result["checksSettled"], true);
    assert_eq!(result["checksSummary"]["passed"], 1);
    assert_eq!(result["mergeQueueOutcome"], "merged");
    assert_eq!(result["pr"]["state"], "merged");
    assert_eq!(host.server.events.take_merged_pulls().len(), 1);
}

#[test]
fn a_repeated_review_operation_key_publishes_once() {
    let host = host(|_| Ok(details("open")));
    let args = json!({
        "action": "set_labels", "forgeAccount": account(), "forgeRepository": "o/r",
        "prNumber": 7, "add": ["bug"], "remove": [], "operationKey": "labels-0001",
    });
    let first = host.call("review_manage", args.clone()).expect("first");
    let writes = |sent: Vec<(String, Value)>| {
        sent.iter()
            .filter(|(method, _)| method == "forgeSetPrLabels")
            .count()
    };
    assert_eq!(writes(host.sent()), 1);

    assert_eq!(
        host.call("review_manage", args.clone()).expect("retry"),
        first
    );
    assert_eq!(writes(host.sent()), 0);

    let mut changed = args;
    changed["add"] = json!(["other"]);
    host.call("review_manage", changed)
        .expect_err("same key, different change");
    assert_eq!(writes(host.sent()), 0);
}

#[test]
fn workflow_tools_use_the_projects_account_and_defaults() {
    let host = host(|_| Ok(Value::Null));
    let done = host
        .call(
            "github_actions",
            json!({"action": "dispatch", "workflowId": 3}),
        )
        .expect("dispatch");
    assert_eq!(done["ok"], true);
    let sent = host.sent();
    assert_eq!(sent[0].0, "ghDispatchWorkflow");
    assert_eq!(sent[0].1["ghAccount"]["login"], "owner");
    assert_eq!(sent[0].1["inputs"], json!({}));
    assert_eq!(sent[0].1["projectLocation"]["path"], "/trees/feature");

    host.call("github_actions", json!({"action": "get_log", "runId": 9}))
        .expect("log");
    let sent = host.sent();
    assert_eq!(sent[0].1["failedOnly"], true);
    assert_eq!(sent[0].1["maxChars"], 40_000);
}

#[test]
fn every_pull_request_tool_is_listed_and_runs() {
    let host = host(|method| {
        Ok(match method {
            "forgeGetRepository" => json!({"repository": {}}),
            "forgeListPullRequests" => json!({"pullRequests": [{}]}),
            _ => json!({}),
        })
    });
    let listed = host.call("gh_list_prs", json!({})).expect("list");
    assert_eq!(listed["count"], 1);
    let names: Vec<&str> = host
        .server
        .tools
        .iter()
        .filter(|spec| spec.domain == "reviews")
        .map(|spec| spec.name)
        .collect();
    assert_eq!(names.len(), 20);
    for name in names {
        // An empty call may be refused for its arguments, never as unknown.
        if let Err(error) = host.call(name, json!({})) {
            assert!(!error.starts_with("Unknown"), "{name}: {error}");
        }
    }
}

#[test]
fn pr_watch_saves_reads_and_deletes_through_the_host_commands() {
    let host = host(|_| Ok(json!({})));
    let watch = json!({"action": "save", "projectId": "p", "prNumber": 7,
        "headBranch": "feature", "watchEnabled": false, "autoMerge": false});

    let saved = host.call("pr_watch", watch.clone()).expect("save");
    assert_eq!(saved["watch"]["headBranch"], "feature");
    let listed = host
        .call("pr_watch", json!({"action": "list", "projectId": "p"}))
        .expect("list");
    assert_eq!(listed["watches"].as_array().unwrap().len(), 1);
    host.call(
        "pr_watch",
        json!({"action": "check", "projectId": "p", "prNumber": 7}),
    )
    .expect("check");

    let mut enabled = watch.clone();
    enabled["watchEnabled"] = json!(true);
    enabled["agentKind"] = json!("codex");
    enabled["config"] = json!({"model": "m"});
    host.call("pr_watch", enabled)
        .expect_err("watching needs a review scope");

    let mut foreign = watch;
    foreign["worktreePath"] = json!("/elsewhere");
    host.call("pr_watch", foreign).expect_err("outside");

    host.call(
        "pr_watch",
        json!({"action": "delete", "projectId": "p", "prNumber": 7}),
    )
    .expect("delete");
    let read = host
        .call(
            "pr_watch",
            json!({"action": "get", "projectId": "p", "prNumber": 7}),
        )
        .expect("get");
    assert!(read["watch"].is_null());
}

#[test]
fn a_remote_ref_names_its_branch() {
    let branches = [
        json!({"name": "feature/a", "isRemote": false}),
        json!({"name": "main", "isRemote": true, "remote": "origin"}),
    ];
    for (reference, expected) in [
        ("origin/main", "main"),
        ("refs/remotes/up/release/2", "release/2"),
        ("refs/heads/dev", "dev"),
        ("feature/a", "feature/a"),
        ("unknown/x", "unknown/x"),
    ] {
        assert_eq!(branch_name_from_remote_ref(reference, &branches), expected);
    }
}

#[test]
fn create_auto_links_pr_and_supports_queue_and_stack_tools() {
    let sha = "a".repeat(40);
    let sha_copy = sha.clone();
    let host = host(move |method| {
        Ok(match method {
            "forgeCreatePr" => json!({"number": 7}),
            "forgeGetPrDetails" => json!({
                "pr": {
                    "number": 7, "state": "open", "headSha": sha_copy,
                    "baseBranch": "main", "title": "Stacked PR",
                    "url": "https://github.com/o/r/pull/7", "isDraft": false,
                    "isInMergeQueue": true,
                    "mergeQueue": { "state": "queued", "position": 1 },
                    "source": { "repository": "o/r", "forge": "github", "host": "https://github.com", "account": account(), "capabilities": {} },
                    "updatedAt": AT
                },
                "isMergeQueueEnabled": true,
                "isInMergeQueue": true,
                "mergeQueue": { "state": "queued", "position": 1 },
                "details": { "headBranch": "feature", "additions": 12, "deletions": 3 }
            }),
            "forgeGetPrStack" => json!({
                "stack": {
                    "kind": "derived",
                    "base": "main",
                    "layers": [
                        { "number": 6, "headBranch": "base", "state": "open" },
                        { "number": 7, "headBranch": "feature", "state": "open" }
                    ]
                }
            }),
            _ => json!({}),
        })
    });

    host.call(
        "review_create_pr",
        json!({"branch": "feature", "baseBranch": "main", "title": "T", "body": "B",
            "forgeAccount": account(), "forgeRepository": "o/r"}),
    )
    .expect("create");
    let thread = host
        .server
        .db
        .execute_op("read_thread", &json!({"id": "t"}))
        .expect("thread");
    assert_eq!(thread["pullRequests"].as_array().unwrap().len(), 1);
    assert_eq!(thread["pullRequests"][0]["number"], 7);
    assert_eq!(thread["pullRequests"][0]["source"], "created");
    assert_eq!(thread["pullRequests"][0]["isInMergeQueue"], true);

    let got = host
        .call(
            "review_get_pr",
            json!({"prNumber": 7, "include": ["stack"], "forgeAccount": account(), "forgeRepository": "o/r"}),
        )
        .expect("get_pr with stack");
    assert_eq!(got["stack"]["kind"], "derived");
    assert_eq!(got["mergeQueue"]["position"], 1);

    host.call(
        "review_merge_pr",
        json!({"prNumber": 7, "queue": "enqueue", "expectedHeadSha": sha, "forgeAccount": account(), "forgeRepository": "o/r"}),
    )
    .expect("enqueue");
    host.call(
        "review_manage",
        json!({"action": "get_stack", "projectId": "p", "prNumber": 7, "forgeAccount": account(), "forgeRepository": "o/r"}),
    )
    .expect("manage get_stack");

    let methods: Vec<String> = host.sent().into_iter().map(|(m, _)| m).collect();
    assert!(
        methods.contains(&"forgeEnqueuePr".to_owned()),
        "{methods:?}"
    );
    assert!(
        methods.contains(&"forgeGetPrStack".to_owned()),
        "{methods:?}"
    );

    host.call(
        "unlink_thread_pr",
        json!({"projectId": "p", "repository": "o/r", "prNumber": 7}),
    )
    .expect("unlink");
    let after = host
        .server
        .db
        .execute_op("read_thread", &json!({"id": "t"}))
        .expect("thread after unlink");
    assert!(after.get("pullRequests").is_none());
}
