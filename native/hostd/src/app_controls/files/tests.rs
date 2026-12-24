//! Ported from the deleted file, terminal and workspace tool tests.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::super::tests::{Calls, caller, fake_mcp, methods, seed_thread};
use super::*;

fn server() -> (tempfile::TempDir, AppControlsMcpServer, Calls) {
    let (dir, mcp, calls) = fake_mcp(|method, _| {
        Ok(match method {
            "readProjectFile" => {
                json!({"status": "ready", "content": "a\r\nb\nc\n", "modifiedAtMs": 5})
            }
            "listProjectTree" => json!({"directoryPath": "", "entries": [
                {"path": "a", "name": "a", "type": "directory"},
                {"path": "b", "name": "b", "type": "file"},
            ]}),
            "gitListWorktrees" => json!({"worktrees": []}),
            _ => Value::Null,
        })
    });
    seed_thread(&mcp, "me", json!({}));
    (dir, mcp, calls)
}

fn call(mcp: &AppControlsMcpServer, name: &str, args: Value) -> Result<Value, String> {
    mcp.dispatch_tool(name, &args, &caller("me"))
}

#[test]
fn a_file_is_read_by_line_range() {
    let (_dir, mcp, _) = server();
    let read = |args| call(&mcp, "read_project_file", args);
    let page = read(json!({"projectId": "p", "path": "f", "startLine": 2, "endLine": 2})).unwrap();
    assert_eq!(page["content"], "b\n");
    let past = read(json!({"projectId": "p", "path": "f", "startLine": 9})).unwrap();
    assert_eq!(past["content"], "");
    for args in [
        json!({"projectId": "p", "path": "f", "startLine": 3, "endLine": 2}),
        json!({"projectId": "p", "path": "f", "expectedModifiedAtMs": 4}),
        json!({"path": "f"}),
    ] {
        assert!(read(args.clone()).is_err(), "{args}");
    }
}

#[test]
fn a_directory_is_paged_and_edits_reach_the_host_command() {
    let (_dir, mcp, calls) = server();
    let page = call(
        &mcp,
        "list_project_files",
        json!({"projectId": "p", "limit": 1}),
    )
    .unwrap();
    assert_eq!(page["count"], 2);
    assert_eq!(page["nextOffset"], 1);
    let args = json!({"projectId": "p", "action": "move", "path": "b"});
    let moved = call(&mcp, "manage_project_file", args).unwrap();
    assert_eq!(moved["moved"], true);
    assert_eq!(moved["nextParentPath"], "");
    assert_eq!(
        methods(&calls).last().map(String::as_str),
        Some("moveProjectEntry")
    );
}

#[test]
fn a_shell_defaults_to_the_callers_checkout() {
    let (_dir, mcp, calls) = server();
    let started = call(&mcp, "manage_terminal", json!({"action": "start"})).unwrap();
    assert_eq!(started["projectId"], "p");
    let (method, payload) = calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!(method, "startShell");
    assert_eq!(payload["shellId"], started["terminalId"]);
    assert!(call(&mcp, "manage_terminal", json!({"action": "write"})).is_err());
}

#[test]
fn workspaces_are_edited_but_the_last_one_stays() {
    let (_dir, mcp, _) = server();
    let listed = |mcp: &AppControlsMcpServer| call(mcp, "list_workspaces", json!({})).unwrap();
    let before = listed(&mcp)["count"].as_u64().unwrap();
    let created = call(&mcp, "create_workspace", json!({"name": " Side "})).unwrap();
    let id = created["workspace"]["id"].clone();
    assert_eq!(created["workspace"]["name"], "Side");
    let renamed = call(
        &mcp,
        "update_workspace",
        json!({"workspaceId": "side", "name": "Main"}),
    )
    .unwrap();
    assert_eq!(renamed["workspace"]["id"], id);
    assert_eq!(listed(&mcp)["count"].as_u64(), Some(before + 1));
    for workspace in listed(&mcp)["workspaces"].as_array().unwrap() {
        let args = json!({"workspaceId": workspace["id"]});
        let _ = call(&mcp, "remove_workspace", args);
    }
    let left = listed(&mcp);
    assert_eq!(left["count"], 1);
    let args = json!({"workspaceId": left["workspaces"][0]["id"]});
    assert_eq!(
        call(&mcp, "remove_workspace", args),
        Err("Cannot remove the last workspace.".to_owned())
    );
}
