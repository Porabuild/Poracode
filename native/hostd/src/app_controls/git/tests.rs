//! Ported from the deleted `git` tool tests.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::super::tests::{Calls, caller, fake_mcp, methods, seed_thread};
use super::*;

fn server() -> (tempfile::TempDir, AppControlsMcpServer, Calls) {
    let (dir, mcp, calls) = fake_mcp(|method, _| {
        Ok(match method {
            "gitListWorktrees" => json!({"worktrees": [
                {"path": "/repo", "branch": "main", "isMain": true, "commit": "c"},
                {"path": "/trees/a", "branch": "a", "isMain": false, "commit": "c"},
            ]}),
            "gitGetRangeDiff" => json!({"diff": "x".repeat(DIFF_MAX_CHARS + 1)}),
            "getGitFileContent" => json!({"oldContent": "abcd", "newContent": "ab"}),
            "gitGetWorktreeSourceBranch" => json!({"sourceBranch": "main"}),
            _ => Value::Null,
        })
    });
    seed_thread(&mcp, "me", json!({"worktreePath": "/trees/a"}));
    (dir, mcp, calls)
}

fn call(mcp: &AppControlsMcpServer, name: &str, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool(name, &args, &caller("me"))
}

fn last(calls: &Calls) -> (String, Value) {
    calls.lock().unwrap().last().cloned().unwrap()
}

#[test]
fn a_checkout_tool_defaults_to_the_callers_worktree() {
    let (_dir, mcp, calls) = server();
    let result = call(&mcp, "git_stage", json!({"all": true})).unwrap();
    assert_eq!(result["projectId"], "p");
    assert_eq!(result["worktreePath"], "/trees/a");
    let (method, payload) = last(&calls);
    assert_eq!(method, "gitStageAll");
    assert_eq!(payload["projectLocation"]["path"], "/trees/a");
    let error = call(
        &mcp,
        "git_stage",
        json!({"all": true, "worktreePath": "/x"}),
    )
    .unwrap_err();
    assert!(error.contains("list_worktrees"), "{error}");
}

#[test]
fn destructive_and_flag_like_requests_are_refused() {
    let (_dir, mcp, calls) = server();
    for (name, args) in [
        ("git_discard", json!({})),
        ("git_discard", json!({"all": true, "paths": ["a"]})),
        ("git_stage", json!({})),
        ("git_range_diff", json!({"base": "--output=x"})),
        ("git_range_diff", json!({"base": "main", "commit": "c"})),
        ("git_branch", json!({"action": "switch", "branch": "-f"})),
        ("git_sync", json!({"action": "push", "remote": "--all"})),
        (
            "remove_worktree",
            json!({"projectId": "p", "worktreePath": "/repo"}),
        ),
        (
            "remove_worktree",
            json!({"projectId": "p", "worktreePath": "/trees/a"}),
        ),
    ] {
        assert!(call(&mcp, name, args.clone()).is_err(), "{name} {args}");
    }
    assert!(
        methods(&calls)
            .iter()
            .all(|method| method == "gitListWorktrees")
    );
}

#[test]
fn large_text_is_capped_and_paged() {
    let (_dir, mcp, _) = server();
    let diff = call(&mcp, "git_range_diff", json!({"commit": "c"})).unwrap();
    assert_eq!(diff["truncated"], true);
    assert_eq!(diff["diff"].as_str().map(str::len), Some(DIFF_MAX_CHARS));
    let sides = call(
        &mcp,
        "git_file_content",
        json!({"filePath": "f", "staged": false, "maxChars": 2}),
    )
    .unwrap();
    assert_eq!(sides["old"]["nextOffset"], 2);
    assert_eq!(sides["new"]["content"], "ab");
}

#[test]
fn a_merge_uses_the_inferred_source_branch() {
    let (_dir, mcp, calls) = server();
    let args = json!({"projectId": "p", "worktreePath": "/trees/a", "action": "merge"});
    let result = call(&mcp, "merge_worktree", args).unwrap();
    assert_eq!(result["sourceBranch"], "main");
    let (method, payload) = last(&calls);
    assert_eq!(method, "gitMergeToSource");
    assert_eq!(payload["worktreeBranch"], "a");
    assert!(payload.get("expectedWorktreeCommit").is_none());
}
