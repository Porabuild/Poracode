//! Which repository folders remote clients may name.
#![allow(clippy::unwrap_used)]

use std::sync::Arc;

use super::*;
use crate::auth::{AuthStore, PAIRING_TTL_MS, PairingOptions};
use crate::db::EmbeddedDb;
use crate::desktop_ipc::protocol::RevertCheckpointHostCall;
use crate::desktop_ipc::supervisor_launcher::{
    SupervisorLauncherError, execute_checkpoint_revert_http,
};
use crate::events::EventBus;
use crate::http_v3::{REMOTE_PROTOCOL_VERSION_HEADER, dispatch_v3_api};
use crate::native_supervisor::NativeSupervisor;
use crate::repositories::tests::{folder, git, make_repository, seed_project};
use crate::repositories::worktree_set::ConfirmedWork;

pub(super) struct Host {
    pub(super) dir: tempfile::TempDir,
    pub(super) db: Arc<EmbeddedDb>,
    pub(super) events: Arc<EventBus>,
    auth: AuthStore,
    pub(super) supervisor: NativeSupervisor,
}

impl Host {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap());
        let events = Arc::new(EventBus::new());
        let supervisor = NativeSupervisor::new_direct(
            dir.path().join("home"),
            Arc::clone(&db),
            Arc::clone(&events),
            Arc::new(
                crate::scrollback::TerminalScrollbackPersistence::with_defaults(Arc::clone(&db)),
            ),
            Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
        );
        std::fs::create_dir(dir.path().join("acme-workspace")).unwrap();
        seed_project(&db, "p", &dir.path().join("acme-workspace"));
        Self {
            auth: AuthStore::open(&dir.path().join("auth.json")),
            dir,
            db,
            events,
            supervisor,
        }
    }

    pub(super) fn token(&self, scopes: &[&str]) -> String {
        let options = PairingOptions {
            scopes: scopes.iter().map(|scope| (*scope).to_owned()).collect(),
            label: None,
            ttl_ms: PAIRING_TTL_MS,
            ephemeral: false,
            session_ttl_ms: None,
        };
        let (pairing, _, _) = self.auth.mint_pairing_with_options(options, false).unwrap();
        self.auth.exchange_pairing(&pairing, None, None).unwrap()["accessToken"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    /// Answers a thread command as the supervisor of a running host does.
    fn supervise(&self, method: &str, payload: &Value) -> Option<crate::command::Outcome<Value>> {
        match method {
            "closeThreadConfirmed" => Some(Ok(json!({ "confirmed": true }))),
            // No source host in a test. Nothing may be lost while it is unknown.
            "forgeGetPrForBranch" => Some(Ok(Value::Null)),
            _ => Some(
                self.supervisor
                    .run_repository_procedure(method, payload)
                    .unwrap_or_else(|| {
                        let reply = self.supervisor.try_dispatch(method, payload).unwrap();
                        reply.map_err(|error| {
                            crate::command::CommandError::new(500, "failed", error)
                        })
                    }),
            ),
        }
    }

    pub(super) fn call(&self, token: &str, procedure: &str, payload: Value) -> (u16, Value) {
        let body = json!({ "procedure": procedure, "payload": payload });
        self.post(token, "/api/git/call", &[], &body)
    }

    pub(super) fn post(
        &self,
        token: &str,
        path: &str,
        extra: &[(String, String)],
        body: &Value,
    ) -> (u16, Value) {
        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Host",
            host_mode: "standalone",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            forwards: None,
            environments: None,
            db: Some(self.db.as_ref()),
            auth: Some(&self.auth),
            events: self.events.as_ref(),
            native_supervisor: Some(&self.supervisor),
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
            base_dir: None,
            durable: None,
            uploads: None,
            local_images: None,
            image_store: None,
            uptime_ms: 0,
            requests_total: 0,
            ws_active: 0,
            helpers: None,
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            computer_use: None,
        };
        let mut headers = vec![
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ];
        headers.extend_from_slice(extra);
        let body = body.to_string();
        let request = V3Request {
            method: "POST",
            path,
            query: &[],
            headers: &headers,
            body: body.as_bytes(),
        };
        let response = dispatch_v3_api(&request, &ctx).unwrap();
        (
            response.status,
            serde_json::from_slice(&response.body).unwrap(),
        )
    }

    /// The status of an ordinary Git read at a folder.
    fn read(&self, token: &str, path: &str) -> u16 {
        let location = folder(&self.dir.path().join(path));
        self.call(
            token,
            "gitListBranches",
            json!({ "projectLocation": location }),
        )
        .0
    }
}

#[test]
fn git_procedures_accept_the_repositories_of_a_project_and_nothing_else() {
    let host = Host::new();
    let token = host.token(&["session:read"]);
    for path in [
        "acme-workspace/api",
        "acme-workspace/a/b/deep",
        "added",
        "trees/fix/api",
        "stranger",
    ] {
        make_repository(&host.dir.path().join(path));
    }
    std::fs::create_dir(host.dir.path().join("acme-workspace/docs")).unwrap();
    assert_eq!(host.read(&token, "acme-workspace/api"), 200);
    for refused in [
        "acme-workspace/docs",
        "acme-workspace/a/b/deep",
        "acme-workspace/api/../../stranger",
        "added",
        "trees/fix/api",
        "stranger",
    ] {
        assert_eq!(host.read(&token, refused), 403, "{refused}");
    }

    let path = |path: &str| host.dir.path().join(path).to_string_lossy().into_owned();
    host.db
        .execute_op(
            "add_project_repository",
            &json!({ "projectId": "p", "repositoryId": "added:1", "path": path("added") }),
        )
        .unwrap();
    let row = serde_json::from_value(json!({
        "worktreePath": path("trees/fix"), "repositoryId": "api", "projectId": "p",
        "name": "api", "locationKind": folder(host.dir.path())["kind"],
        "sourcePath": path("acme-workspace/api"), "checkoutPath": path("trees/fix/api"),
        "branch": "fix", "createdByUs": true, "state": "ready",
    }))
    .unwrap();
    host.db.save_worktree_repositories(&[row]).unwrap();
    assert_eq!(host.read(&token, "added"), 200);
    assert_eq!(host.read(&token, "trees/fix/api"), 200);
    assert_ne!(host.read(&token, "trees/fix"), 403, "the thread folder");
    assert_eq!(host.read(&token, "stranger"), 403);

    // The rows outlive the project, the access does not.
    assert!(host.db.delete_project("p", &host.events).unwrap());
    assert_eq!(
        host.db
            .worktree_repositories(None, Some("p"))
            .unwrap()
            .len(),
        1
    );
    for path in ["acme-workspace/api", "added", "trees/fix/api"] {
        assert_eq!(host.read(&token, path), 403, "{path}");
    }
}

#[cfg(unix)]
#[test]
fn a_repository_swapped_for_a_link_out_of_the_project_is_refused() {
    let host = Host::new();
    let token = host.token(&["session:read"]);
    let api = host.dir.path().join("acme-workspace/apps/api");
    make_repository(&api);
    make_repository(&host.dir.path().join("stranger"));
    assert_eq!(host.read(&token, "acme-workspace/apps/api"), 200);
    std::fs::remove_dir_all(&api).unwrap();
    std::os::unix::fs::symlink(host.dir.path().join("stranger"), &api).unwrap();
    assert_eq!(host.read(&token, "acme-workspace/apps/api"), 403);
}

#[test]
fn changing_repositories_needs_the_scope_that_manages_projects() {
    let host = Host::new();
    make_repository(&host.dir.path().join("added"));
    let reader = host.token(&["session:read", "session:operate"]);
    let manager = host.token(&["session:read", "projects:manage"]);
    let add = json!({ "projectId": "p", "path": host.dir.path().join("added") });
    assert_eq!(
        host.call(&reader, "addProjectRepository", add.clone()).0,
        403
    );
    let (status, added) = host.call(&manager, "addProjectRepository", add.clone());
    assert_eq!(status, 200, "{added}");
    let (status, again) = host.call(&manager, "addProjectRepository", add);
    assert_eq!(
        (status, &again["error"]["code"]),
        (409, &json!("repository_already_added")),
        "{again}"
    );

    let id = &added["result"]["repositories"][0]["id"];
    let update = json!({ "projectId": "p", "repositoryId": id,
        "patch": { "baseBranch": "main", "description": "d" } });
    assert_eq!(
        host.call(&reader, "updateProjectRepository", update.clone())
            .0,
        403
    );
    let (_, updated) = host.call(&manager, "updateProjectRepository", update);
    assert_eq!(updated["result"]["repositories"][0]["baseBranch"], "main");
    let (status, listed) = host.call(
        &reader,
        "listProjectRepositories",
        json!({ "projectId": "p" }),
    );
    assert_eq!(status, 200);
    let seen = &listed["result"]["repositories"][0];
    assert_eq!(seen["description"], "d");
}

fn commit_a_file(folder: &std::path::Path) {
    git(folder, &["init", "--quiet", "-b", "main"]);
    git(folder, &["config", "core.autocrlf", "false"]);
    std::fs::write(folder.join("file"), "committed").unwrap();
    git(folder, &["add", "-A"]);
    git(folder, &["commit", "--quiet", "-m", "work"]);
}

/// A folder with the repositories `api` and `web-app`, each with one commit,
/// and a thread that has a prompt and an answer.
pub(super) fn folder_with_a_thread() -> Host {
    let host = Host::new();
    for name in ["api", "web-app"] {
        let path = host.dir.path().join("acme-workspace").join(name);
        std::fs::create_dir(&path).unwrap();
        commit_a_file(&path);
    }
    let now = "2026-01-01T00:00:00.000Z";
    let thread = json!({ "id": "t", "projectId": "p", "title": "T", "agentKind": "sample",
        "config": {}, "status": "idle", "attention": "none", "presentationMode": "gui",
        "createdAt": now, "updatedAt": now });
    let item = |id: &str, kind: &str| json!({ "id": id, "type": kind, "state": "completed", "payload": {}, "streams": {} });
    let items = [
        item("one", "user_message"),
        item("two", "assistant_message"),
    ];
    for (op, params) in [
        ("upsert_thread", json!({ "thread": thread, "sortOrder": 0 })),
        (
            "replace_thread_runtime_items",
            json!({ "threadId": "t", "items": items }),
        ),
    ] {
        host.db.execute_op(op, &params).unwrap();
    }
    host
}

#[test]
fn a_rewind_covers_every_repository_and_refuses_before_the_conversation_changes() {
    let host = folder_with_a_thread();
    let project = host.dir.path().join("acme-workspace");
    let dispatch = |method: &str, item: &str| {
        let payload = json!({ "threadId": "t", "checkpointItemId": item,
            "projectLocation": folder(&project) });
        host.supervisor.try_dispatch(method, &payload).unwrap()
    };
    dispatch("createFileCheckpoint", "one").unwrap();
    std::fs::write(project.join("api/file"), "edited").unwrap();
    std::fs::write(project.join("web-app/new"), "added").unwrap();
    dispatch("createFileCheckpoint", "two").unwrap();
    let blocker = project.join("web-app/.git/MERGE_HEAD");
    std::fs::write(&blocker, "").unwrap();
    let revert = || {
        execute_checkpoint_revert_http(
            &host.db,
            &host.events,
            Some(&host.supervisor),
            None,
            &RevertCheckpointHostCall {
                thread_id: "t".into(),
                checkpoint_item_id: "one".into(),
                operation_key: "op".into(),
            },
        )
    };
    let journal = || {
        let key = json!({ "operationKey": "op" });
        host.db.execute_op("read_checkpoint_revert", &key).unwrap()
    };
    let refused = revert().unwrap_err();
    let SupervisorLauncherError::CheckpointRefused { reason, message } = &refused else {
        unreachable!("{refused:?}");
    };
    assert_eq!(reason, "CHECKPOINT_REPOSITORY_BLOCKED");
    assert!(message.contains("web-app"), "{message}");
    assert!(journal().is_null());
    assert_eq!(
        std::fs::read_to_string(project.join("api/file")).unwrap(),
        "edited"
    );

    std::fs::remove_file(blocker).unwrap();
    let done = revert().unwrap();
    assert_eq!(done["filesPhase"], "completed", "{done}");
    assert_eq!(
        std::fs::read_to_string(project.join("api/file")).unwrap(),
        "committed"
    );
    assert!(!project.join("web-app/new").exists());
    let left = host.db.checkpoint_repositories("t", None).unwrap();
    assert!(left.iter().all(|row| row.checkpoint_item_id == "one"));
    // The shortened history started a cleanup in the background.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while !host.db.checkpoint_ref_cleanup().unwrap().is_empty() {
        assert!(
            std::time::Instant::now() < deadline,
            "refs were not removed"
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

#[test]
fn a_restore_that_fails_names_the_repository() {
    let host = folder_with_a_thread();
    let project = host.dir.path().join("acme-workspace");
    let payload = json!({ "threadId": "t", "checkpointItemId": "one",
        "projectLocation": folder(&project) });
    host.supervisor
        .try_dispatch("createFileCheckpoint", &payload)
        .unwrap()
        .unwrap();
    std::fs::write(project.join("web-app/file"), "edited").unwrap();
    // Reading works with a locked index, writing does not.
    std::fs::write(project.join("web-app/.git/index.lock"), "").unwrap();
    let refused = execute_checkpoint_revert_http(
        &host.db,
        &host.events,
        Some(&host.supervisor),
        None,
        &RevertCheckpointHostCall {
            thread_id: "t".into(),
            checkpoint_item_id: "one".into(),
            operation_key: "op".into(),
        },
    )
    .unwrap_err();
    let SupervisorLauncherError::CheckpointRefused { reason, message } = &refused else {
        unreachable!("{refused:?}");
    };
    assert_eq!(reason, "CHECKPOINT_REPOSITORY_RESTORE_FAILED");
    assert!(message.contains("web-app"), "{message}");
    let key = json!({ "operationKey": "op" });
    let journal = host.db.execute_op("read_checkpoint_revert", &key).unwrap();
    assert_eq!(journal["outcome"], "failed", "{journal}");
}

#[test]
fn a_plain_folder_is_told_from_one_without_repositories() {
    let host = folder_with_a_thread();
    let location = folder(&host.dir.path().join("acme-workspace"));
    let call = |method: &str| {
        let payload = json!({ "projectId": "p", "projectLocation": location, "changes": true });
        host.supervisor
            .try_dispatch(method, &payload)
            .unwrap()
            .unwrap()
    };
    assert_eq!(call("getGitStatus")["isRepo"], false);
    assert_eq!(call("listProjectRepositories")["layout"], "folder");
    let described = call("describeRepositories");
    assert_eq!(described["repositories"].as_array().unwrap().len(), 2);
    assert_eq!(described["repositories"][0]["changedFiles"], 0);
}

/// A thread folder from its creation over HTTP to the deletion of its thread.
#[test]
fn a_thread_folder_is_made_read_and_deleted_with_its_thread() {
    let host = folder_with_a_thread();
    let reader = host.token(&["session:read"]);
    let operator = host.token(&["session:read", "session:operate"]);
    let create = json!({ "projectId": "p", "branch": "fix", "operationKey": "one", "selections": [
        { "repositoryId": "api", "baseBranch": "main" },
        { "repositoryId": "web-app", "baseBranch": "main" },
    ] });
    assert_eq!(
        host.call(&reader, "createRepositoryWorktree", create.clone())
            .0,
        403
    );
    let (status, created) = host.call(&operator, "createRepositoryWorktree", create);
    assert_eq!(status, 200, "{created}");
    let tree = created["result"]["worktreePath"].as_str().unwrap();
    let root = std::path::Path::new(tree);
    let data = host.dir.path().canonicalize().unwrap();
    assert!(root.canonicalize().unwrap().starts_with(data), "{tree}");

    // An agent works in the folder, a client in one repository of it.
    let at = json!({ "projectId": "p", "worktreePath": tree });
    let (status, listed) = host.call(&reader, "listWorktreeRepositories", at.clone());
    assert_eq!(status, 200, "{listed}");
    std::fs::write(root.join("api/file"), "edited").unwrap();
    for repository in listed["result"].as_array().unwrap() {
        assert_eq!(repository["currentBranch"], "fix");
        let payload = json!({ "projectLocation": repository["location"] });
        let (status, state) = host.call(&reader, "getGitStatus", payload);
        assert_eq!(status, 200, "{state}");
        let changed = usize::from(repository["repositoryId"] == "api");
        assert_eq!(
            state["result"]["unstaged"].as_array().unwrap().len(),
            changed
        );
    }
    let (_, work) = host.call(&reader, "inspectWorktreeRemoval", at.clone());
    assert_eq!(work["result"][0]["uncommitted"], 1, "{work}");
    // A repository that is not the project's is not looked into.
    let strange = host.dir.path().join("strange");
    make_repository(&strange);
    std::fs::write(strange.join("secret"), "x").unwrap();
    let strange = json!({ "projectId": "p", "worktreePath": strange });
    let (_, listed) = host.call(&reader, "listWorktreeRepositories", strange.clone());
    assert_eq!(listed["result"], json!([]));
    let (status, _) = host.call(&reader, "inspectWorktreeRemoval", strange);
    assert_eq!(status, 404);
    let restore = json!({ "projectId": "p", "worktreePath": tree, "repositoryId": "api" });
    assert_eq!(
        host.call(&reader, "restoreRepositoryBranch", restore).0,
        403
    );
    let bad = json!({ "projectId": "p", "worktreePath": tree, "operationKey": "two",
        "selections": [{ "repositoryId": "api", "baseBranch": "main" }] });
    let (status, refused) = host.call(&operator, "addWorktreeRepositories", bad);
    assert_eq!(status, 409, "{refused}");
    assert_eq!(refused["error"]["code"], "repository_already_in_thread");

    let mut thread = host
        .db
        .execute_op("read_thread", &json!({ "id": "t" }))
        .unwrap();
    thread["worktreePath"] = json!(tree);
    thread["worktreeBranch"] = json!("fix");
    host.db
        .execute_op(
            "upsert_thread",
            &json!({ "thread": thread, "sortOrder": 0 }),
        )
        .unwrap();
    let supervisor = |method: &str, payload: Value| host.supervise(method, &payload);
    let commands = crate::thread_commands::ThreadCommands {
        db: &host.db,
        events: &host.events,
        supervisor: &supervisor,
        run_script: &|_, _| Ok(()),
    };
    // A client that does not ask the user cannot delete the edited file.
    let old = json!({ "projectLocation": folder(&host.dir.path().join("acme-workspace")), "path": tree,
        "force": true, "deleteBranch": true });
    let (status, refused) = host.call(&operator, "gitRemoveWorktree", old);
    assert_eq!(status, 409, "{refused}");
    assert_eq!(refused["error"]["code"], "repository_work_at_risk");
    let boolean = json!({ "projectLocation": folder(&host.dir.path().join("acme-workspace")),
        "path": tree, "confirmedRepositoryWork": true });
    let (status, refused) = host.call(&operator, "gitRemoveWorktree", boolean);
    assert_eq!(status, 400, "{refused}");
    assert_eq!(refused["error"]["code"], "invalid_request");
    let bulk = crate::thread_commands::RemoveThreads {
        thread_ids: &["t".to_owned()],
        archive: false,
        worktrees: true,
        confirmed_work: ConfirmedWork::default(),
    };
    for refused in [
        commands.delete_worktree_group("p", tree, &["t".to_owned()], &ConfirmedWork::default()),
        commands.remove_threads(&bulk),
    ] {
        let refused = refused.unwrap_err();
        assert_eq!(refused.code, "repository_work_at_risk");
        assert!(refused.message.contains("api"), "{}", refused.message);
    }
    assert!(root.join("api/file").exists() && host.db.thread_exists("t"));

    // The cleanup script writes a file after the first check. The agent was
    // stopped, but the second check keeps the folder and the thread.
    let mut project = host
        .db
        .execute_op("read_project", &json!({ "id": "p" }))
        .unwrap();
    project["scripts"] = json!({ "cleanupScript": "make a file" });
    let save = json!({ "project": project, "sortOrder": 0 });
    host.db.execute_op("upsert_project", &save).unwrap();
    let confirmed = |work: &Value| {
        ConfirmedWork::read(&json!({ "confirmedRepositoryWork": work["result"] })).unwrap()
    };
    let (_, seen) = host.call(&reader, "inspectWorktreeRemoval", at.clone());
    let writes = |_: &Value, _: &str| {
        std::fs::write(root.join("api/late"), "work").map_err(|error| error.to_string())
    };
    let late = crate::thread_commands::ThreadCommands {
        run_script: &writes,
        ..commands
    };
    let refused = late
        .delete_worktree_group("p", tree, &["t".to_owned()], &confirmed(&seen))
        .unwrap_err();
    assert_eq!(refused.code, "repository_work_at_risk");
    assert!(root.join("api/late").exists() && host.db.thread_exists("t"));

    let (_, seen) = host.call(&reader, "inspectWorktreeRemoval", at);
    late.delete_worktree_group("p", tree, &["t".to_owned()], &confirmed(&seen))
        .unwrap_or_else(|error| unreachable!("{}", error.message));
    assert!(!root.exists());
    assert!(
        host.db
            .worktree_repositories(None, Some("p"))
            .unwrap()
            .is_empty()
    );
    for name in ["api", "web-app"] {
        let main = host.dir.path().join("acme-workspace").join(name);
        assert!(main.join("file").exists());
        let refs = std::fs::read_dir(main.join(".git/refs/heads")).unwrap();
        assert_eq!(refs.count(), 1, "the branch of {name}");
    }
    assert!(
        host.db
            .execute_op("read_thread", &json!({ "id": "t" }))
            .unwrap()
            .is_null()
    );
}

/// A project with one repository, and the ordinary worktree of thread `t`.
fn ordinary_worktree() -> (Host, std::path::PathBuf) {
    let host = Host::new();
    let project = host.dir.path().join("acme-workspace");
    commit_a_file(&project);
    let added = host
        .supervise(
            "gitAddWorktree",
            &json!({ "projectLocation": folder(&project), "branch": "fix",
                "createBranch": true, "startPoint": "main" }),
        )
        .unwrap()
        .unwrap();
    let tree = std::path::PathBuf::from(added["path"].as_str().unwrap());
    let thread = json!({ "id": "t", "projectId": "p", "title": "t", "agentKind": "sample",
        "config": {}, "status": "idle", "attention": "none", "worktreePath": tree,
        "worktreeBranch": "fix", "createdAt": "2026-01-01T00:00:00.000Z",
        "updatedAt": "2026-01-01T00:00:00.000Z" });
    let save = json!({ "thread": thread, "sortOrder": 0 });
    host.db.execute_op("upsert_thread", &save).unwrap();
    (host, tree)
}

#[test]
fn unsaved_changes_in_an_ordinary_worktree_are_never_deleted_unseen() {
    use crate::thread_commands::{RemoveThreads, ThreadCommands};

    type Removal = fn(&ThreadCommands<'_>, &str) -> crate::command::Outcome<()>;
    let removals: [(&str, Removal); 3] = [
        ("group", |commands, tree| {
            let nothing = ConfirmedWork::default();
            commands.delete_worktree_group("p", tree, &["t".to_owned()], &nothing)
        }),
        ("bulk", |commands, _| {
            commands.remove_threads(&RemoveThreads {
                thread_ids: &["t".to_owned()],
                archive: false,
                worktrees: true,
                confirmed_work: ConfirmedWork::default(),
            })
        }),
        // The purge of old archived threads, which asks nobody.
        ("purge", |commands, _| commands.remove_owned_worktree("t")),
    ];
    for (name, remove) in removals {
        for file in ["file", "new"] {
            let (host, tree) = ordinary_worktree();
            std::fs::write(tree.join(file), "not committed").unwrap();
            let supervisor = |method: &str, payload: Value| host.supervise(method, &payload);
            let commands = ThreadCommands {
                db: &host.db,
                events: &host.events,
                supervisor: &supervisor,
                run_script: &|_, _| Ok(()),
            };
            let result = remove(&commands, tree.to_str().unwrap());
            assert_eq!(
                std::fs::read_to_string(tree.join(file)).ok().as_deref(),
                Some("not committed"),
                "{name} deleted {file}"
            );
            assert_eq!(
                result.unwrap_err().code,
                "repository_work_at_risk",
                "{name}"
            );
            assert!(host.db.thread_exists("t"), "{name}");
        }
    }
}

#[test]
fn an_ordinary_worktree_goes_once_its_work_is_confirmed_or_saved() {
    let removes = |host: &Host, tree: &std::path::Path, seen: &Value, script: &str| {
        let writes = |_: &Value, name: &str| {
            std::fs::write(tree.join(name), "late").map_err(|error| error.to_string())
        };
        if !script.is_empty() {
            let read = json!({ "id": "p" });
            let mut project = host.db.execute_op("read_project", &read).unwrap();
            project["scripts"] = json!({ "cleanupScript": script });
            let save = json!({ "project": project, "sortOrder": 0 });
            host.db.execute_op("upsert_project", &save).unwrap();
        }
        let supervisor = |method: &str, payload: Value| host.supervise(method, &payload);
        let commands = crate::thread_commands::ThreadCommands {
            db: &host.db,
            events: &host.events,
            supervisor: &supervisor,
            run_script: &writes,
        };
        let confirmed = ConfirmedWork::read(&json!({ "confirmedRepositoryWork": seen })).unwrap();
        let removed = commands.delete_worktree_group(
            "p",
            tree.to_str().unwrap(),
            &["t".to_owned()],
            &confirmed,
        );
        assert_eq!(removed.is_ok(), !tree.exists());
        assert_eq!(removed.is_ok(), !host.db.thread_exists("t"));
        removed.map_err(|error| error.code)
    };
    let at_risk = Err("repository_work_at_risk".to_owned());
    let nothing = json!([]);

    // What a client reads after the refusal is enough to confirm it.
    let (host, tree) = ordinary_worktree();
    let reader = host.token(&["session:read"]);
    std::fs::write(tree.join("new"), "work").unwrap();
    assert_eq!(removes(&host, &tree, &nothing, ""), at_risk);
    let at = json!({ "projectId": "p", "worktreePath": tree });
    let (_, seen) = host.call(&reader, "inspectWorktreeRemoval", at);
    // The cleanup script writes one more file than the user has seen.
    assert_eq!(removes(&host, &tree, &seen["result"], "late"), at_risk);
    std::fs::remove_file(tree.join("late")).unwrap();
    assert_eq!(removes(&host, &tree, &seen["result"], "new"), Ok(()));

    // Commits stay on their branch; those of a detached HEAD would be lost.
    for detached in [false, true] {
        let (host, tree) = ordinary_worktree();
        if detached {
            git(&tree, &["switch", "--quiet", "--detach"]);
        }
        std::fs::write(tree.join("new"), "work").unwrap();
        git(&tree, &["add", "-A"]);
        git(&tree, &["commit", "--quiet", "-m", "more"]);
        let expected = if detached { at_risk.clone() } else { Ok(()) };
        assert_eq!(removes(&host, &tree, &nothing, ""), expected);
    }

    // A folder that is gone already has nothing to lose.
    let (host, tree) = ordinary_worktree();
    std::fs::remove_dir_all(&tree).unwrap();
    assert_eq!(removes(&host, &tree, &nothing, ""), Ok(()));
}

#[test]
fn a_project_made_from_folders_needs_the_scope_that_manages_projects() {
    let host = Host::new();
    make_repository(&host.dir.path().join("added"));
    let payload = json!({ "name": "acme", "paths": [host.dir.path().join("added")] });
    let operator = host.token(&["session:read", "session:operate"]);
    let manager = host.token(&["session:read", "projects:manage"]);
    let call = |token: &str| host.call(token, "createProjectFromFolders", payload.clone());
    assert_eq!(call(&operator).0, 403);
    let (status, made) = call(&manager);
    assert_eq!(status, 200, "{made}");
    let id = &made["result"]["id"];
    let (_, listed) = host.call(
        &manager,
        "listProjectRepositories",
        json!({ "projectId": id }),
    );
    assert_eq!(listed["result"]["layout"], "separate", "{listed}");
}
