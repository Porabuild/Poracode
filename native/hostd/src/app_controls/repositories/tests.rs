//! App controls in a project with several repositories, on real Git folders.
#![allow(clippy::unwrap_used)]

use std::path::Path;

use super::super::tests::{Calls, caller, fake_mcp, methods, seed_thread};
use super::*;
use crate::native_supervisor::NativeSupervisor;
use crate::repositories::tests::{git, make_repository, seed_project};

struct Host {
    server: AppControlsMcpServer,
    native: Arc<NativeSupervisor>,
    calls: Calls,
    // Dropped last: Windows cannot delete a folder with open files in it.
    dir: tempfile::TempDir,
}

impl Host {
    /// Agents start and stop; everything else is done by the real supervisor.
    fn new(names: &[&str]) -> Self {
        let slot: Arc<Mutex<Option<Weak<NativeSupervisor>>>> = Arc::default();
        let real = Arc::clone(&slot);
        let (dir, mut server, calls) = fake_mcp(move |method, payload| match method {
            "startThread" | "ensureThreadRunning" => Ok(json!({})),
            "closeThreadConfirmed" => Ok(json!({ "confirmed": true })),
            _ => {
                let native = real.lock().unwrap().as_ref().and_then(Weak::upgrade);
                native
                    .and_then(|native| native.try_dispatch(method, payload))
                    .unwrap_or_else(|| Err(format!("no reply to {method}")))
            }
        });
        let project = dir.path().join("acme-workspace");
        std::fs::create_dir_all(&project).unwrap();
        for name in names {
            let path = project.join(name);
            make_repository(&path);
            std::fs::write(path.join("file"), "x").unwrap();
            git(&path, &["add", "-A"]);
            git(&path, &["commit", "--quiet", "-m", "work"]);
        }
        seed_project(&server.db, "p", &project);
        let native = Arc::new(NativeSupervisor::new_direct(
            dir.path().join("home"),
            Arc::clone(&server.db),
            Arc::clone(&server.events),
            Arc::new(
                crate::scrollback::TerminalScrollbackPersistence::with_defaults(Arc::clone(
                    &server.db,
                )),
            ),
            Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
        ));
        *slot.lock().unwrap() = Some(Arc::downgrade(&native));
        server.native_supervisor = Some(Arc::downgrade(&native));
        Self {
            dir,
            server,
            native,
            calls,
        }
    }

    fn call(&self, tool: &str, args: Value, thread: &str) -> Result<Value, String> {
        self.server.dispatch_tool(tool, &args, &caller(thread))
    }

    fn thread(&self, id: &str) -> Value {
        self.server.require_thread(id).unwrap()
    }
}

fn names(folder: &Value) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(folder.as_str().unwrap())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[test]
fn a_moved_thread_and_its_child_work_in_the_same_repositories() {
    let host = Host::new(&["api", "web-app"]);
    seed_thread(&host.server, "caller", json!({}));
    // The real supervisor of this test has no agent to start again.
    seed_thread(&host.server, "t", json!({ "status": "inactive" }));
    let api = json!([{ "repositoryId": "api" }]);
    let moved = host
        .call(
            "move_thread_to_worktree",
            json!({ "threadId": "t", "operationKey": "move-t-one", "repositories": api }),
            "caller",
        )
        .unwrap();
    assert_eq!(moved["outcome"], "moved", "{moved}");
    assert_eq!(moved["runtime"], "not_reopened", "{moved}");
    assert_eq!(names(&moved["worktreePath"]), ["api"]);
    assert_eq!(host.thread("t")["worktreePath"], moved["worktreePath"]);

    let child = host
        .call(
            "create_thread",
            json!({ "projectId": "p", "prompt": "go", "worktreeIsNewBranch": true,
                "agentKind": "codex", "config": { "model": "m" } }),
            "t",
        )
        .unwrap();
    let row = host.thread(child["threadId"].as_str().unwrap());
    assert_ne!(row["worktreePath"], moved["worktreePath"]);
    assert_eq!(names(&row["worktreePath"]), ["api"], "{child}");
    let started = host.calls.lock().unwrap();
    let (_, launch) = started
        .iter()
        .rfind(|(method, _)| method == "startThread")
        .unwrap();
    assert_eq!(launch["projectLocation"]["path"], row["worktreePath"]);
}

#[test]
fn a_child_with_a_missing_repository_does_not_start() {
    let host = Host::new(&["api", "web-app"]);
    seed_thread(&host.server, "caller", json!({}));
    let error = host
        .call(
            "create_thread",
            json!({ "projectId": "p", "prompt": "go", "agentKind": "codex",
                "config": { "model": "m" }, "repositories": [{ "repositoryId": "gone" }] }),
            "caller",
        )
        .unwrap_err();
    assert!(error.contains("gone"), "{error}");
    assert!(!methods(&host.calls).contains(&"startThread".to_owned()));
    let single = Host::new(&[""]);
    seed_thread(&single.server, "caller", json!({}));
    let error = single
        .call(
            "create_thread",
            json!({ "projectId": "p", "prompt": "go", "agentKind": "codex",
                "config": { "model": "m" }, "repositories": [{ "repositoryId": "" }] }),
            "caller",
        )
        .unwrap_err();
    assert!(error.contains("one repository"), "{error}");
}

#[test]
fn worktrees_of_a_plain_folder_are_listed_with_their_repositories() {
    let host = Host::new(&["api", "web-app"]);
    let listed = || {
        host.call("list_worktrees", json!({ "projectId": "p" }), "caller")
            .unwrap()
    };
    seed_thread(&host.server, "caller", json!({}));
    assert_eq!(listed()["count"], 0);
    let made = host
        .native
        .try_dispatch(
            "createRepositoryWorktree",
            &json!({ "projectId": "p", "branch": "fix", "operationKey": "one", "selections": [
                { "repositoryId": "api", "baseBranch": "main" }] }),
        )
        .unwrap()
        .unwrap();
    let after = listed();
    assert_eq!(after["count"], 1);
    let tree = &after["worktrees"][0];
    assert_eq!(tree["path"], made["worktreePath"]);
    assert_eq!(tree["branch"], "fix");
    assert_eq!(tree["repositories"][0]["repository"], "api");

    // In the thread's folder, the others are named so that one can be added.
    seed_thread(
        &host.server,
        "t",
        json!({ "worktreePath": made["worktreePath"], "worktreeBranch": "fix" }),
    );
    let inside = host.call("list_repositories", json!({}), "t").unwrap();
    assert_eq!(inside["count"], 1, "{inside}");
    assert_eq!(inside["notInThread"][0]["repository"], "web-app");
}

#[test]
fn an_ordinary_project_lists_its_worktrees_as_before() {
    let host = Host::new(&[""]);
    seed_thread(&host.server, "caller", json!({}));
    let listed = host
        .call("list_worktrees", json!({ "projectId": "p" }), "caller")
        .unwrap();
    let main = listed["worktrees"][0].as_object().unwrap();
    assert_eq!(main["isMain"], true);
    assert!(!main.contains_key("repositories"));
    assert!(!methods(&host.calls).contains(&"listProjectRepositories".to_owned()));
}

#[test]
fn only_the_agent_of_a_thread_folder_can_ask_for_a_repository() {
    let host = Host::new(&["api", "web-app"]);
    seed_thread(&host.server, "main", json!({}));
    let args = json!({ "repositoryId": "api", "reason": "Needed." });
    let ask = |args: &Value, identity: &McpThreadIdentity| {
        let wrapped = json!({ "operation": "add_repository", "params": args });
        host.server
            .dispatch_tool("poracode_run", &wrapped, identity)
            .unwrap_err()
    };
    let claimed = McpThreadIdentity {
        verified: false,
        ..caller("main")
    };
    assert!(ask(&args, &claimed).contains("Only the agent"));
    assert!(ask(&args, &caller("main")).contains("main checkout"));
    for bad in [
        json!({ "repositoryId": "api" }),
        json!({ "repositoryId": "api", "reason": "  " }),
    ] {
        assert!(ask(&bad, &caller("main")).contains("reason"));
    }
    assert!(Path::new(&host.dir.path().join("acme-workspace/api")).exists());
}

#[test]
fn deleting_a_thread_folder_needs_the_work_the_user_agreed_to_lose() {
    let host = Host::new(&["api", "web-app"]);
    seed_thread(&host.server, "caller", json!({}));
    seed_thread(&host.server, "t", json!({ "status": "inactive" }));
    let moved = host
        .call(
            "move_thread_to_worktree",
            json!({ "threadId": "t", "operationKey": "move-t-one",
                "repositories": [{ "repositoryId": "api" }] }),
            "caller",
        )
        .unwrap();
    let folder = Path::new(moved["worktreePath"].as_str().unwrap());
    std::fs::write(folder.join("api/file"), "edited").unwrap();
    std::fs::write(folder.join("api/new"), "work").unwrap();
    let seen = |uncommitted: u64| json!([{ "repositoryId": "api", "uncommitted": uncommitted, "unpushed": 0 }]);
    let delete = |tool: &str, confirmed: Option<Value>| {
        let mut args = match tool {
            "delete_thread" => json!({ "threadId": "t" }),
            _ => json!({ "projectId": "p", "worktreePath": folder, "threadIds": ["t"] }),
        };
        if let Some(confirmed) = confirmed {
            args["confirmedRepositoryWork"] = confirmed;
        }
        host.call(tool, args, "caller")
    };
    for tool in ["delete_thread", "delete_worktree_group"] {
        for confirmed in [None, Some(seen(1))] {
            let error = delete(tool, confirmed).unwrap_err();
            assert!(error.contains("api (2 uncommitted files"), "{error}");
        }
        let error = delete(tool, Some(json!(true))).unwrap_err();
        assert!(error.contains("must be of type"), "{error}");
    }
    assert!(!methods(&host.calls).contains(&"closeThreadConfirmed".to_owned()));
    assert!(folder.join("api/new").exists());
    delete("delete_thread", Some(seen(2))).unwrap();
    assert!(!folder.exists());
}

#[test]
fn removing_a_thread_folder_without_threads_passes_the_confirmation_on() {
    let host = Host::new(&["api"]);
    seed_thread(&host.server, "caller", json!({}));
    let made = host
        .native
        .try_dispatch(
            "createRepositoryWorktree",
            &json!({ "projectId": "p", "branch": "fix", "operationKey": "one",
                "selections": [{ "repositoryId": "api", "baseBranch": "main" }] }),
        )
        .unwrap()
        .unwrap();
    let folder = Path::new(made["worktreePath"].as_str().unwrap());
    std::fs::write(folder.join("api/new"), "work").unwrap();
    let remove = |uncommitted: u64| {
        let seen = json!([{ "repositoryId": "api", "uncommitted": uncommitted, "unpushed": 0 }]);
        let args = json!({ "projectId": "p", "worktreePath": folder, "force": true,
            "confirmedRepositoryWork": seen });
        host.call("remove_worktree", args, "caller")
    };
    let error = remove(0).unwrap_err();
    assert!(error.contains("api (1 uncommitted files"), "{error}");
    remove(1).unwrap();
    assert!(!folder.exists());
}

#[test]
fn a_plain_folder_gets_no_worktree_of_its_own() {
    let host = Host::new(&["api", "web-app"]);
    seed_thread(&host.server, "caller", json!({}));
    let args = json!({ "projectId": "p", "branch": "fix", "createBranch": true });
    let refused = host.call("create_worktree", args, "caller").unwrap_err();
    assert!(refused.contains("create_thread"), "{refused}");
    assert!(!methods(&host.calls).contains(&"gitAddWorktree".to_owned()));
}
