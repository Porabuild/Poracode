//! Ported from the deleted `threadLifecycle`, `threadWorktreeMove` and
//! `catalogOrder` tests.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::super::tests::{Calls, caller, fake_mcp, methods, seed_project, seed_thread};
use super::*;

fn server() -> (tempfile::TempDir, AppControlsMcpServer, Calls) {
    let (dir, mcp, calls) = fake_mcp(|method, _| {
        Ok(match method {
            "getGitStatus" => json!({"isRepo": true}),
            "closeThreadConfirmed" => json!({"confirmed": true}),
            "gitAddWorktree" => json!({"path": "/trees/moved"}),
            "gitListWorktrees" => json!({"worktrees": []}),
            _ => Value::Null,
        })
    });
    seed_thread(&mcp, "me", json!({}));
    seed_thread(&mcp, "t", json!({}));
    (dir, mcp, calls)
}

fn call(mcp: &AppControlsMcpServer, name: &str, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool(name, &args, &caller("me"))
}

fn stored(mcp: &AppControlsMcpServer, id: &str) -> Value {
    mcp.db
        .execute_op("read_thread", &json!({ "id": id }))
        .unwrap()
}

#[test]
fn a_fork_is_a_new_inactive_thread_and_deleting_removes_it() {
    let (_dir, mcp, _) = server();
    // Only a completed turn of a chat can be forked.
    mcp.db
        .execute_op(
            "replace_thread_runtime_items",
            &json!({"threadId": "t", "items": [{"id": "reply", "type": "assistant_message",
                "state": "completed", "payload": {}, "streams": {}}]}),
        )
        .unwrap();
    mcp.db
        .execute_op(
            "replace_thread_completed_turns",
            &json!({"threadId": "t", "turns": [{"startedAt": "2026-01-01", "endedAt": "2026-01-01",
                "anchorItemId": "reply"}]}),
        )
        .unwrap();
    let fork = call(
        &mcp,
        "fork_thread",
        json!({"sourceThreadId": "t", "title": "copy"}),
    )
    .unwrap();
    let id = fork["threadId"].as_str().unwrap();
    assert_eq!(stored(&mcp, id)["status"], "inactive");
    let deleted = call(&mcp, "delete_thread", json!({"threadId": id})).unwrap();
    assert_eq!(deleted["removedOwnedWorktree"], false);
    assert!(stored(&mcp, id).is_null());
}

#[test]
fn deleting_a_thread_keeps_its_worktree_when_stop_is_unconfirmed() {
    let (_dir, mcp, calls) = fake_mcp(|method, _| {
        Ok(match method {
            "closeThreadConfirmed" => json!({"confirmed": false}),
            _ => Value::Null,
        })
    });
    seed_thread(&mcp, "me", json!({}));
    seed_thread(
        &mcp,
        "t",
        json!({"worktreePath": "/trees/t", "done": true, "status": "inactive"}),
    );
    let result = call(&mcp, "delete_thread", json!({"threadId": "t"})).unwrap();
    assert_eq!(result["removedOwnedWorktree"], false);
    assert!(stored(&mcp, "t").is_null());
    assert!(!methods(&calls).iter().any(|name| name.starts_with("git")));
}

#[test]
fn a_move_creates_a_checkout_once_per_operation_key() {
    let (_dir, mcp, calls) = server();
    let args = json!({"threadId": "t", "operationKey": "move-0001"});
    let moved = call(&mcp, "move_thread_to_worktree", args.clone()).unwrap();
    assert_eq!(moved["outcome"], "moved");
    assert_eq!(moved["runtime"], "reopened");
    let row = stored(&mcp, "t");
    assert_eq!(row["worktreePath"], "/trees/moved");
    assert_eq!(row["worktreeBranch"], moved["branch"]);
    let replay = call(&mcp, "move_thread_to_worktree", args).unwrap();
    assert_eq!(replay, moved);
    let added = methods(&calls)
        .iter()
        .filter(|method| *method == "gitAddWorktree")
        .count();
    assert_eq!(added, 1);
    let again = json!({"threadId": "t", "operationKey": "move-0002"});
    let error = call(&mcp, "move_thread_to_worktree", again).unwrap_err();
    assert!(error.contains("main checkout"), "{error}");
}

#[test]
fn the_calling_thread_is_never_deleted_or_moved() {
    let (_dir, mcp, calls) = server();
    for (name, args) in [
        ("delete_thread", json!({"threadId": "me"})),
        (
            "delete_worktree_group",
            json!({"projectId": "p", "worktreePath": "/trees/a", "threadIds": ["me"]}),
        ),
        (
            "move_thread_to_worktree",
            json!({"threadId": "me", "operationKey": "move-0001"}),
        ),
    ] {
        let error = call(&mcp, name, args).expect_err(name);
        assert!(error.contains("your own thread"), "{name}: {error}");
    }
    assert!(methods(&calls).is_empty());
}

#[test]
fn the_sidebar_order_and_the_saved_draft_change_through_the_catalog() {
    let (_dir, mcp, _) = server();
    seed_project(&mcp, "q", json!({"kind": "posix", "path": "/q"}));
    let moved = json!({"projectId": "q", "targetProjectId": "p", "placement": "before",
                       "operationKey": "order-0001"});
    assert_eq!(
        call(&mcp, "reorder_project", moved).unwrap(),
        json!({"changed": true})
    );
    let missing = json!({"projectId": "p", "threadId": "t", "targetThreadId": "no",
                         "placement": "after", "operationKey": "order-0002"});
    assert!(call(&mcp, "reorder_thread", missing).is_err());
    let draft = json!({"projectId": "p", "lastDraftConfig": null, "operationKey": "draft-001"});
    call(&mcp, "set_project_draft_config", draft).unwrap();
}

#[test]
fn a_retried_order_change_does_not_move_rows_again() {
    let (_dir, mcp, _) = server();
    seed_project(&mcp, "q", json!({"kind": "posix", "path": "/q"}));
    let moved = json!({"projectId": "q", "targetProjectId": "p", "placement": "before",
                       "operationKey": "order-0001"});
    let first = call(&mcp, "reorder_project", moved.clone()).unwrap();
    let back = json!({"projectId": "q", "targetProjectId": "p", "placement": "after",
                      "operationKey": "order-0002"});
    call(&mcp, "reorder_project", back).unwrap();
    assert_eq!(call(&mcp, "reorder_project", moved.clone()).unwrap(), first);
    // Had the retry moved `q` again, this would be a no-op.
    let again = json!({"projectId": "q", "targetProjectId": "p", "placement": "before",
                       "operationKey": "order-0003"});
    assert_eq!(
        call(&mcp, "reorder_project", again).unwrap(),
        json!({"changed": true})
    );
    let mut reused = moved;
    reused["placement"] = json!("after");
    assert!(call(&mcp, "reorder_project", reused).is_err());

    let draft = json!({"projectId": "p", "lastDraftConfig": {"model": "m"},
                       "operationKey": "draft-001"});
    let saved = call(&mcp, "set_project_draft_config", draft.clone()).unwrap();
    assert_eq!(saved, json!({"changed": true}));
    assert_eq!(
        call(&mcp, "set_project_draft_config", draft).unwrap(),
        saved
    );
}
