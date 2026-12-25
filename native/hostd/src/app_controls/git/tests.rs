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

/// A checkout with the repositories `""`, `api` and `web-app`.
fn server_with_repositories() -> (tempfile::TempDir, AppControlsMcpServer, Calls) {
    let (dir, mcp, calls) = fake_mcp(|method, payload| {
        // Asked from inside, a repository does not know the others.
        if method == "describeRepositories" && payload["projectLocation"]["path"] != "/repo" {
            return Ok(json!({ "repositories": [] }));
        }
        let entry = |id: &str, name: &str, path: &str, changed: u64| {
            json!({ "repository": id, "name": name, "submodule": false, "branch": "main",
                "location": { "kind": "posix", "path": path }, "changedFiles": changed })
        };
        match method {
            "describeRepositories" => Ok(json!({ "repositories": [
                entry("", "acme-workspace", "/repo", 1),
                entry("api", "api", "/repo/api", 2),
                entry("web-app", "web-app", "/repo/web-app", 0),
                { "repository": "docs", "name": "docs", "error": "not available" },
            ]})),
            "getGitStatus" => Ok(json!({ "isRepo": true })),
            "getGitDiffBatch" => Ok(json!({ "staged": {}, "unstaged": { "file": "d" } })),
            _ => Ok(Value::Null),
        }
    });
    seed_thread(&mcp, "me", json!({}));
    (dir, mcp, calls)
}

#[test]
fn status_names_the_other_repositories_that_have_changes() {
    let (_dir, mcp, calls) = server_with_repositories();
    let ids = |answer: &Value| -> Vec<String> {
        answer["otherRepositories"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["repository"].as_str().unwrap().to_owned())
            .collect()
    };
    let status = call(&mcp, "git_status", json!({"include": []})).unwrap();
    assert!(status.get("repository").is_none());
    assert_eq!(ids(&status), ["api", "docs"]);
    let status = call(
        &mcp,
        "git_status",
        json!({"include": [], "repository": "api"}),
    )
    .unwrap();
    assert_eq!(status["repository"], "api");
    assert_eq!(ids(&status), ["", "docs"]);
    let requested = calls.lock().unwrap();
    let (_, payload) = requested
        .iter()
        .rfind(|(method, _)| method == "getGitStatus")
        .unwrap();
    assert_eq!(payload["projectLocation"]["path"], "/repo/api");
}

#[test]
fn a_diff_reads_the_named_repository_only() {
    let (_dir, mcp, calls) = server_with_repositories();
    let diff = call(&mcp, "git_diff", json!({"repository": "web-app"})).unwrap();
    assert_eq!(diff["repository"], "web-app");
    assert_eq!(diff["unstagedFiles"], json!(["file"]));
    assert_eq!(last(&calls).1["projectLocation"]["path"], "/repo/web-app");
    for unknown in ["../secret", "docs"] {
        let error = call(&mcp, "git_diff", json!({"repository": unknown})).unwrap_err();
        assert!(error.contains(unknown), "{error}");
    }
    let listed = call(&mcp, "list_repositories", json!({})).unwrap();
    assert_eq!(listed["count"], 4);
}

#[test]
fn repositories_that_cannot_be_read_do_not_look_unchanged() {
    let (_dir, mcp, _) = server();
    let status = call(&mcp, "git_status", json!({"include": []})).unwrap();
    assert!(status["otherRepositoriesError"].is_string(), "{status}");
    assert!(call(&mcp, "list_repositories", json!({})).is_err());
}

/// Git cannot list the folder of a thread whose project has no repository of
/// its own. The host's records can.
#[test]
fn a_thread_folder_without_a_root_repository_is_a_checkout() {
    let (_dir, mcp, calls) = fake_mcp(|method, _| match method {
        "gitListWorktrees" => Err("not a git repository".to_owned()),
        "getGitStatus" => Ok(json!({ "isRepo": false })),
        _ => Ok(Value::Null),
    });
    seed_thread(&mcp, "me", json!({ "worktreePath": "/trees/fix" }));
    assert!(call(&mcp, "git_status", json!({ "include": [] })).is_err());
    let row = serde_json::from_value(json!({
        "worktreePath": "/trees/fix", "repositoryId": "api", "projectId": "p",
        "name": "api", "locationKind": "posix", "sourcePath": "/repo/api",
        "checkoutPath": "/trees/fix/api", "branch": "fix", "createdByUs": true, "state": "ready",
    }))
    .unwrap();
    mcp.db.save_worktree_repositories(&[row]).unwrap();
    let status = call(&mcp, "git_status", json!({ "include": [] })).unwrap();
    assert_eq!(status["worktreePath"], "/trees/fix");
    let requested = calls.lock().unwrap();
    let (_, payload) = requested
        .iter()
        .rfind(|(method, _)| method == "getGitStatus")
        .unwrap();
    assert_eq!(payload["projectLocation"]["path"], "/trees/fix");
}
