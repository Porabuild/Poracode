#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::path::Path;
use std::time::{Duration, Instant};

use super::super::tests::test_mcp_with_supervisor;
use super::*;

const WINDOWS: bool = cfg!(windows);

fn seed(server: &AppControlsMcpServer, root: &Path, actions: &[(&str, &str)]) {
    let actions: Vec<Value> = actions
        .iter()
        .map(|(id, command)| json!({ "id": id, "name": format!("Run {id}"), "command": command }))
        .collect();
    let project = json!({
        "id": "p",
        "name": "Project",
        "location": {
            "kind": if WINDOWS { "windows" } else { "posix" },
            "path": root.to_string_lossy(),
        },
        "createdAt": "2026-01-01T00:00:00.000Z",
        "scripts": { "actions": actions },
    });
    server
        .db
        .execute_op(
            "upsert_project",
            &json!({ "project": project, "sortOrder": 0 }),
        )
        .expect("seed project");
}

fn call(server: &AppControlsMcpServer, params: Value) -> Result<Value, String> {
    server.dispatch_tool("project_action", &params, &McpThreadIdentity::default())
}

fn run(server: &AppControlsMcpServer, action: &str, key: &str) -> Value {
    call(
        server,
        json!({ "action": "run", "projectId": "p", "actionId": action, "operationKey": key }),
    )
    .expect("run")
}

fn finished(server: &AppControlsMcpServer, terminal_id: &Value) -> Value {
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let status = call(
            server,
            json!({ "action": "status", "terminalId": terminal_id }),
        )
        .expect("status");
        if status["status"] != "running" {
            return status;
        }
        assert!(Instant::now() < deadline, "the action did not end");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn an_action_reports_its_output_and_its_own_exit_status() {
    let (dir, server, native) = test_mcp_with_supervisor();
    let script = if WINDOWS {
        "# say it\nWrite-Output ('marker-' + 'ran')\ncmd /c exit 3\nWrite-Output after"
    } else {
        "# say it\necho marker-\"ran\"\nsh -c 'exit 3'\necho after"
    };
    seed(&server, dir.path(), &[("check", script)]);

    let started = run(&server, "check", "operation-1");
    let terminal_id = started["terminalId"].clone();
    assert_eq!(started["name"], "Run check");
    assert_eq!(started["projectId"], "p");
    assert!(started["worktreePath"].is_null());
    let status = finished(&server, &terminal_id);
    assert_eq!(status["status"], "exited", "{status}");
    assert_eq!(status["exitCode"], 3, "{status}");

    let read = call(
        &server,
        json!({ "action": "read", "terminalId": terminal_id }),
    )
    .expect("read");
    assert_eq!(read["outputAvailable"], true);
    assert_eq!(read["exitCode"], 3);
    let data = read["data"].as_str().expect("data");
    assert!(data.contains("marker-ran"), "{data:?}");
    assert!(!data.contains("after"), "{data:?}");

    // A lost reply is answered from the receipt, without a second shell.
    assert_eq!(run(&server, "check", "operation-1"), started);
    let listed = call(&server, json!({ "action": "list", "projectId": "p" })).expect("list");
    assert_eq!(
        listed["actions"],
        json!([{ "id": "check", "name": "Run check" }])
    );
    assert_eq!(listed["runs"].as_array().expect("runs").len(), 1);
    assert_eq!(listed["runs"][0]["status"], "exited");
    native.terminal().clean_shutdown();
}

#[test]
fn an_active_action_is_not_started_twice_and_can_be_stopped() {
    let (dir, server, native) = test_mcp_with_supervisor();
    let script = if WINDOWS {
        "Start-Sleep -Seconds 120"
    } else {
        "sleep 120"
    };
    seed(&server, dir.path(), &[("serve", script)]);

    let first = run(&server, "serve", "operation-1");
    assert_eq!(first["status"], "running");
    let terminal_id = first["terminalId"].clone();
    assert_eq!(
        run(&server, "serve", "operation-2")["terminalId"],
        terminal_id
    );

    let stop = json!({ "action": "stop", "terminalId": terminal_id });
    let stopped = call(&server, stop.clone()).expect("stop");
    assert_eq!(stopped["status"], "stopped", "{stopped}");
    assert!(stopped["exitCode"].is_null());
    assert!(
        !native
            .terminal()
            .tracks_shell(terminal_id.as_str().unwrap())
    );
    assert_eq!(call(&server, stop).expect("again")["status"], "stopped");

    let next = run(&server, "serve", "operation-3");
    assert_ne!(next["terminalId"], terminal_id);
    call(
        &server,
        json!({ "action": "stop", "terminalId": next["terminalId"] }),
    )
    .expect("stop next");
    native.terminal().clean_shutdown();
}

#[test]
fn refused_runs_start_nothing_and_keep_their_key() {
    let (dir, server, native) = test_mcp_with_supervisor();
    seed(&server, dir.path(), &[("empty", "# only a comment\n")]);
    let refused = |params: Value| call(&server, params).expect_err("refused");
    let start = |action: &str| {
        json!({ "action": "run", "projectId": "p", "actionId": action,
                "operationKey": format!("operation-{action}") })
    };
    assert_eq!(
        refused(start("empty")),
        "The project action has no executable commands."
    );
    assert_eq!(refused(start("missing")), "Project action not found.");
    assert_eq!(
        refused(json!({ "action": "status", "terminalId": "shell:none" })),
        "Project action run not found on this host."
    );
    assert!(
        native
            .terminal()
            .dispatch("listTerminals", &json!({}))
            .expect("terminals")
            .as_array()
            .is_some_and(Vec::is_empty)
    );
    // A refusal leaves its key free: the same request runs once it can.
    seed(&server, dir.path(), &[("empty", "echo now\n")]);
    let started = call(&server, start("empty")).expect("retry");
    assert_eq!(finished(&server, &started["terminalId"])["exitCode"], 0);
    native.terminal().clean_shutdown();
}

#[test]
fn an_action_runs_in_a_registered_worktree_only() {
    let (dir, server, native) = test_mcp_with_supervisor();
    let repo = dir.path().join("repo");
    // Git lists the resolved path; macOS keeps its temporary folders behind a link.
    let tree = if cfg!(target_os = "macos") {
        dir.path().canonicalize().expect("real path").join("tree")
    } else {
        dir.path().join("tree")
    };
    std::fs::create_dir(&repo).expect("repo");
    let git = |args: &[&str]| {
        let status = std::process::Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
            .args(["-c", "commit.gpgsign=false"])
            .args(args)
            .output()
            .expect("git");
        assert!(status.status.success(), "{status:?}");
    };
    git(&["init", "--quiet"]);
    git(&["commit", "--quiet", "--allow-empty", "-m", "start"]);
    git(&[
        "worktree",
        "add",
        "--quiet",
        "-b",
        "side",
        tree.to_str().expect("path"),
    ]);
    seed(&server, &repo, &[("mark", "mkdir marked")]);

    let request = |path: &Path, key: &str| {
        json!({ "action": "run", "projectId": "p", "actionId": "mark",
                "worktreePath": path.to_string_lossy(), "operationKey": key })
    };
    assert!(
        call(
            &server,
            request(&dir.path().join("elsewhere"), "operation-1")
        )
        .expect_err("unregistered")
        .starts_with("No worktree found")
    );
    let started = call(&server, request(&tree, "operation-2")).expect("run");
    let status = finished(&server, &started["terminalId"]);
    assert_eq!(status["exitCode"], 0, "{status}");
    assert!(tree.join("marked").is_dir());
    assert!(!repo.join("marked").exists());
    native.terminal().clean_shutdown();
}
