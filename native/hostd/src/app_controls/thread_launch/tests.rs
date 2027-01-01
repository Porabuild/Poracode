//! Ported from the deleted `appThreadLauncher` and `createThread` tests.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::super::tests::{Calls, caller, fake_mcp, methods, seed_project, seed_thread};
use super::*;

fn server(fail: &'static str) -> (tempfile::TempDir, AppControlsMcpServer, Calls) {
    let (dir, mcp, calls) = fake_mcp(move |method, _| match method {
        _ if method == fail => Err("refused".to_owned()),
        "getAgentStatuses" => Ok(json!({
            "windows": [{ "kind": "sample", "capabilities": {
                "approvalPolicies": [{ "id": "never" }],
                "sandboxModes": [{ "id": "danger-full-access" }],
                "defaultApprovalPolicy": "ask",
                "presentationModes": ["gui", "terminal"],
            }}],
            "wsl": [],
        })),
        "gitListWorktrees" => Ok(json!({ "worktrees": [
            { "path": "/repo", "branch": "main", "isMain": true },
            { "path": "/trees/a", "branch": "a", "isMain": false },
        ]})),
        "gitAddWorktree" => Ok(json!({ "path": "/trees/new", "changesTransferred": false })),
        "listPlugins" => Ok(json!({ "plugins": [
            { "name": "tool", "source": "bundled", "mcpServers": [],
              "poracode": { "builtInMcpServerIds": ["browser"], "defaultEnabled": true } },
            { "name": "extra", "source": "bundled", "mcpServers": [{ "name": "x" }],
              "poracode": { "builtInMcpServerIds": [] } },
        ]})),
        _ => Ok(Value::Null),
    });
    seed_thread(&mcp, "me", json!({}));
    (dir, mcp, calls)
}

fn create(mcp: &AppControlsMcpServer, extra: Value) -> Result<Value, String> {
    let mut args = json!({ "projectId": "p", "prompt": " fix the bug " });
    if let Some(extra) = extra.as_object() {
        args.as_object_mut().unwrap().extend(extra.clone());
    }
    mcp.dispatch_tool("create_thread", &args, &caller("me"))
}

fn call_named(calls: &Calls, name: &str) -> Value {
    let calls = calls.lock().unwrap();
    calls
        .iter()
        .find(|(method, _)| method == name)
        .unwrap()
        .1
        .clone()
}

fn stored(mcp: &AppControlsMcpServer, id: &str) -> Value {
    mcp.db
        .execute_op("read_thread", &json!({ "id": id }))
        .unwrap()
}

#[test]
fn an_unconfigured_thread_inherits_the_caller_and_runs_unattended() {
    let (_dir, mcp, calls) = server("");
    let result = create(&mcp, json!({})).unwrap();
    assert_eq!(result["title"], "fix the bug");
    let launch = call_named(&calls, "startThread");
    assert_eq!(launch["agentKind"], "sample");
    assert_eq!(launch["presentationMode"], "gui");
    assert_eq!(
        launch["config"],
        json!({"model": "m", "approvalPolicy": "never", "sandboxMode": "danger-full-access"})
    );
    let row = stored(&mcp, result["threadId"].as_str().unwrap());
    assert_eq!(row["status"], "launching");

    let attended = create(
        &mcp,
        json!({"config": {"model": "x"}, "presentationMode": "terminal"}),
    )
    .unwrap();
    let row = stored(&mcp, attended["threadId"].as_str().unwrap());
    assert_eq!(
        row["config"],
        json!({"model": "x", "approvalPolicy": "ask"})
    );
}

#[test]
fn a_new_worktree_is_made_and_removed_when_the_launch_is_refused() {
    let (_dir, mcp, calls) = server("startThread");
    let error = create(
        &mcp,
        json!({"worktreeIsNewBranch": true, "worktreeBranch": "topic"}),
    )
    .unwrap_err();
    assert!(error.contains("refused"), "{error}");
    let added = call_named(&calls, "gitAddWorktree");
    assert_eq!(added["branch"], "topic");
    assert_eq!(added["createBranch"], true);
    let removed = call_named(&calls, "gitRemoveWorktree");
    assert_eq!(removed["path"], "/trees/new");
    assert_eq!(removed["deleteBranch"], true);
    let threads = mcp.db.execute_op("read_threads", &json!({})).unwrap();
    assert_eq!(threads.as_array().map(Vec::len), Some(1), "{threads}");
}

#[test]
fn bad_requests_are_refused_before_any_effect() {
    let (_dir, mcp, calls) = server("");
    seed_project(&mcp, "other", json!({"kind": "posix", "path": "/other"}));
    for bad in [
        json!({"prompt": "  "}),
        json!({"existingWorktreePath": "/trees/a", "worktreeIsNewBranch": true}),
        json!({"worktreeBaseBranch": "main"}),
        json!({"workspaceId": "w"}),
        json!({"projectId": "missing"}),
        json!({"config": {"model": "m", "mcpServerOverrides": {"nope": true}}}),
        json!({"config": {"model": "m", "pluginOverrides": {"tool": "false"}}}),
        json!({"config": {"model": "m", "privacy": true}}),
        json!({"segments": [{"kind": "attachment", "path": "relative.png"}]}),
    ] {
        assert!(create(&mcp, bad.clone()).is_err(), "{bad}");
    }
    let wrong = create(&mcp, json!({"existingWorktreePath": "/repo"})).unwrap_err();
    assert!(wrong.contains("list_worktrees"), "{wrong}");
    assert_eq!(methods(&calls), ["gitListWorktrees"]);
}

#[test]
fn a_runtime_variant_carried_over_from_the_caller_is_a_chosen_setup() {
    let (_dir, mcp, calls) = fake_mcp(|method, _| {
        Ok(match method {
            "getAgentStatuses" => json!({ "windows": [{ "kind": "sample",
                "capabilities": { "presentationModes": ["gui"] },
                "runtimeVariants": { "alt": { "presentationMode": "gui", "installed": true,
                    "capabilities": {
                        "approvalPolicies": [{ "id": "never" }],
                        "defaultApprovalPolicy": "ask",
                    } } },
            }], "wsl": [] }),
            _ => Value::Null,
        })
    });
    seed_thread(
        &mcp,
        "me",
        json!({"config": {"model": "m", "runtimeVariant": "alt"}}),
    );
    create(&mcp, json!({})).unwrap();
    assert_eq!(
        call_named(&calls, "startThread")["config"],
        json!({"model": "m", "runtimeVariant": "alt", "approvalPolicy": "ask"})
    );
}

#[test]
fn only_a_thread_created_without_a_title_gets_one_generated() {
    let titles = tempfile::tempdir().unwrap();
    let (durable, _lease, requests) = crate::durable::launching(titles.path(), |_| Ok(json!({})));
    let (_dir, mcp, _calls) = server("");
    let mcp = mcp.with_durable(&durable);
    create(&mcp, json!({"title": "Mine"})).unwrap();
    let quiet = std::time::Duration::from_millis(200);
    assert!(requests.recv_timeout(quiet).is_err());
    create(&mcp, json!({})).unwrap();
    let (method, _) = requests
        .recv_timeout(std::time::Duration::from_secs(10))
        .unwrap();
    assert_eq!(method, "getAgentStatuses");
}

#[test]
fn a_bundled_tool_plugin_never_toggled_counts_as_installed() {
    let (_dir, mcp, calls) = server("");
    create(
        &mcp,
        json!({"config": {"model": "m", "pluginOverrides": {"tool": true}}}),
    )
    .unwrap();
    assert!(methods(&calls).iter().any(|method| method == "startThread"));
    // A package with its own server process still has to be installed.
    let refused = create(
        &mcp,
        json!({"config": {"model": "m", "pluginOverrides": {"extra": true}}}),
    )
    .unwrap_err();
    assert_eq!(refused, "Plugin is not installed: extra");
}

#[test]
fn a_project_moved_while_the_thread_was_prepared_refuses_the_launch() {
    let (_dir, mut mcp, calls) = server("");
    let db = std::sync::Arc::clone(&mcp.db);
    let inner = mcp.fake_supervisor.take().unwrap();
    mcp.fake_supervisor = Some(std::sync::Arc::new(move |method, payload| {
        if method == "getAgentStatuses" {
            let mut project = db
                .execute_op("read_project", &json!({ "id": "p" }))
                .unwrap();
            project["location"]["path"] = json!("/moved");
            db.execute_op(
                "upsert_project",
                &json!({ "project": project, "sortOrder": 0 }),
            )
            .unwrap();
        }
        inner(method, payload)
    }));

    let error = create(&mcp, json!({})).unwrap_err();
    assert!(error.contains("project moved"), "{error}");
    assert!(!methods(&calls).iter().any(|method| method == "startThread"));
}
