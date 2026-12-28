//! Ported from the deleted `src/host/remote/projectCommands.test.ts`.
#![allow(clippy::unwrap_used)]

use std::cell::RefCell;

use super::*;

struct Host {
    db: EmbeddedDb,
    events: EventBus,
    calls: RefCell<Vec<(String, Value)>>,
    // Dropped last: Windows cannot delete a folder with open files in it.
    dir: tempfile::TempDir,
}

impl Host {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db = EmbeddedDb::open(&dir.path().join("state.sqlite")).unwrap();
        Self {
            dir,
            db,
            events: EventBus::new(),
            calls: RefCell::default(),
        }
    }

    fn seed(&self, extra: Value, sort_order: i64) {
        let mut project = json!({
            "id": "p", "name": "P", "createdAt": "2026-01-01T00:00:00.000Z",
            "location": derive_location(&self.path("p"), cfg!(windows)),
        });
        for (key, value) in extra.as_object().unwrap() {
            project[key] = value.clone();
        }
        let input = json!({ "project": project, "sortOrder": sort_order });
        self.db.execute_op("upsert_project", &input).unwrap();
    }

    fn thread(&self, id: &str, status: &str) {
        let thread = json!({
            "id": id, "projectId": "p", "title": id, "agentKind": "sample", "config": {},
            "status": status, "attention": "none",
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z",
        });
        let input = json!({ "thread": thread, "sortOrder": 0 });
        self.db.execute_op("upsert_thread", &input).unwrap();
    }

    fn path(&self, name: &str) -> String {
        self.dir.path().join(name).to_string_lossy().into_owned()
    }

    fn row(&self, id: &str) -> Value {
        let input = json!({ "id": id });
        self.db.execute_op("read_project", &input).unwrap()
    }

    fn sort_order(&self, id: &str) -> i64 {
        rusqlite::Connection::open(self.dir.path().join("state.sqlite"))
            .unwrap()
            .query_row("SELECT sort_order FROM projects WHERE id=?", [id], |row| {
                row.get(0)
            })
            .unwrap()
    }

    fn count(&self) -> usize {
        let rows = self.db.execute_op("read_projects", &json!({})).unwrap();
        rows.as_array().unwrap().len()
    }

    /// Runs a command; `reply` answers the supervisor procedures.
    fn run_with(
        &self,
        command: Value,
        reply: impl Fn(&str, &Value) -> Outcome<Value>,
    ) -> (Outcome<ProjectCommandResult>, bool) {
        let supervisor = |method: &str, payload: Value| {
            let result = reply(method, &payload);
            self.calls.borrow_mut().push((method.to_owned(), payload));
            Some(result)
        };
        let commands = ProjectCommands::new(&self.db, &self.events, &supervisor);
        let result = commands.run(&command);
        (result, commands.effect_started())
    }

    fn run(&self, command: Value) -> Outcome<ProjectCommandResult> {
        self.run_with(command, |_, _| Ok(json!({ "confirmed": true })))
            .0
    }

    fn refusal(&self, command: Value) -> String {
        self.run(command).unwrap_err().code
    }

    fn methods(&self) -> Vec<String> {
        self.calls
            .borrow()
            .iter()
            .map(|(name, _)| name.clone())
            .collect()
    }
}

#[test]
fn update_keeps_the_order_identity_location_and_draft() {
    let host = Host::new();
    host.seed(
        json!({ "lastDraftConfig": { "agentKind": "sample", "config": { "model": "m" } } }),
        41,
    );
    let before = host.row("p");
    let result = host
        .run(json!({ "kind": "update", "projectId": "p", "patch": {
            "name": "Renamed", "id": "other", "createdAt": "x", "sortOrder": 7,
            "location": { "kind": "posix", "path": "/elsewhere" },
            "lastDraftConfig": null, "workspaceId": "w",
        }}))
        .unwrap();
    let mut expected = before;
    expected["name"] = json!("Renamed");
    assert_eq!(result.project.unwrap(), expected);
    assert_eq!(host.row("p"), expected);
    assert_eq!((host.count(), host.sort_order("p")), (1, 41));
}

#[test]
fn update_sets_and_clears_optional_settings() {
    let host = Host::new();
    host.seed(json!({}), 0);
    let settings = json!({
        "icon": "lucide:rocket:blue",
        "scripts": { "setupScript": "make", "actions": [] },
        "searchSettings": { "useIgnoreFiles": false, "exclude": { "dist": true } },
        "worktreeLocation": { "mode": "project-relative" },
        "ghAccount": { "host": "github.com", "login": "sample" },
        "worktreeBaseBranch": "origin/main",
        "pinnedBranches": ["main"],
        "pluginOverrides": { "sample": false },
        "mcpServers": [],
    });
    host.run(json!({ "kind": "update", "projectId": "p", "patch": settings }))
        .unwrap();
    let row = host.row("p");
    for (key, value) in settings.as_object().unwrap() {
        assert_eq!(&row[key], value, "{key}");
    }
    let cleared: Map<String, Value> = settings
        .as_object()
        .unwrap()
        .keys()
        .map(|key| (key.clone(), Value::Null))
        .collect();
    host.run(json!({ "kind": "update", "projectId": "p", "patch": cleared }))
        .unwrap();
    let row = host.row("p");
    for key in cleared.keys() {
        assert!(row[key].is_null() || row[key] == json!([]), "{key}");
    }
}

#[test]
fn update_refuses_values_that_a_client_could_not_read_back() {
    let host = Host::new();
    host.seed(json!({}), 0);
    let before = host.row("p");
    for patch in [
        json!({ "name": "" }),
        json!({ "name": null }),
        json!({ "scripts": 5 }),
        json!({ "scripts": { "actions": [{ "id": "a" }] } }),
        json!({ "searchSettings": { "exclude": { "dist": "yes" } } }),
        json!({ "worktreeLocation": { "mode": "elsewhere" } }),
        json!({ "pinnedBranches": [""] }),
        json!({ "ghAccount": { "host": "github.com" } }),
        json!({ "disabled": "no" }),
        json!({ "mcpServers": [{ "id": "s", "name": "poracode",
            "transport": { "type": "http", "url": "https://example.test" } }] }),
        json!({ "mcpServers": [{ "id": "s", "name": "s", "transport": { "type": "other" } }] }),
    ] {
        let code = host.refusal(json!({ "kind": "update", "projectId": "p", "patch": patch }));
        assert_eq!(code, "invalid_project", "{patch}");
    }
    for icon in [
        "file:../secret.png",
        "file:/etc/icon.png",
        "file:C:/icon.png",
        "file:a\\b.png",
        "lucide:a:b:c",
        "https://example.test/icon.png",
    ] {
        let code =
            host.refusal(json!({ "kind": "update", "projectId": "p", "patch": { "icon": icon } }));
        assert_eq!(code, "invalid_project_path", "{icon}");
    }
    assert_eq!(host.row("p"), before);
}

#[test]
fn echoed_mcp_markers_restore_the_stored_secret_or_are_refused() {
    let host = Host::new();
    let server = |id: &str, key: &str| {
        json!({ "id": id, "name": id, "description": "", "enabled": true, "timeoutMs": 30000,
            "transport": { "type": "stdio", "command": "run", "args": [], "env": { "KEY": key } } })
    };
    host.seed(json!({ "mcpServers": [server("s", "stored")] }), 0);
    let marker = crate::app_controls::REDACTED_VALUE;
    let mut echoed = server("s", marker);
    echoed["enabled"] = json!(false);
    host.run(json!({ "kind": "update", "projectId": "p", "patch": { "mcpServers": [echoed] } }))
        .unwrap();
    let mut expected = server("s", "stored");
    expected["enabled"] = json!(false);
    assert_eq!(host.row("p")["mcpServers"], json!([expected]));

    let refused = json!({ "kind": "update", "projectId": "p",
        "patch": { "mcpServers": [server("new", marker)] } });
    assert_eq!(
        host.refusal(refused),
        "mcp_redaction_without_existing_secret"
    );
    assert_eq!(host.row("p")["mcpServers"], json!([expected]));
}

#[test]
fn registration_sorts_new_projects_first_and_reuses_a_known_folder() {
    let host = Host::new();
    host.seed(
        json!({ "scripts": { "actions": [], "setupScript": "keep" } }),
        5,
    );
    let added = host
        .run(json!({ "kind": "add-existing", "path": host.path("new"), "workspaceId": "w" }))
        .unwrap();
    let project = added.project.unwrap();
    assert_eq!(
        (added.created, &project["name"]),
        (Some(true), &json!("new"))
    );
    assert_eq!(project["workspaceId"], "w");
    assert!(host.sort_order(project["id"].as_str().unwrap()) < 0);

    let mut expected = host.row("p");
    let again = json!({ "kind": "add-existing", "path": host.path("p") });
    let reused = host.run(again.clone()).unwrap();
    assert_eq!(reused.created, Some(false));
    assert_eq!(reused.project.unwrap(), expected);
    let mut named = again;
    named["name"] = json!("Label");
    host.run(named).unwrap();
    expected["name"] = json!("Label");
    assert_eq!(host.row("p"), expected);
    assert_eq!((host.count(), host.sort_order("p")), (2, 5));
}

#[test]
fn create_makes_the_folder_and_only_then_becomes_unsafe_to_repeat() {
    let host = Host::new();
    let parent = host.path("");
    let command = json!({ "kind": "create", "parentPath": parent, "name": "fresh" });
    let (created, _) = host.run_with(command.clone(), |_, _| Ok(Value::Null));
    assert_eq!(created.unwrap().created, Some(true));
    assert!(host.dir.path().join("fresh").is_dir());
    let (refused, effect) = host.run_with(command, |_, _| Ok(Value::Null));
    assert_eq!(refused.unwrap_err().code, "project_directory_failed");
    assert!(!effect);
}

#[test]
fn unsafe_names_and_paths_are_refused_before_any_effect() {
    let host = Host::new();
    let source = json!({ "kind": "url", "url": "https://example.test/repo.git" });
    for name in ["../up", "a/b", "a\\b", "..", " ", "a:b"] {
        for kind in ["create", "clone"] {
            let code = host.refusal(json!({ "kind": kind, "parentPath": host.path(""),
                "name": name, "source": source }));
            assert!(code.starts_with("invalid_project"), "{kind} {name}: {code}");
        }
    }
    let traversal = host.path("..");
    for path in ["relative/folder", "folder", traversal.as_str()] {
        for command in [
            json!({ "kind": "add-existing", "path": path }),
            json!({ "kind": "create", "parentPath": path, "name": "n" }),
            json!({ "kind": "clone", "parentPath": path, "name": "n", "source": source }),
            json!({ "kind": "relocate", "projectId": "p", "path": path }),
        ] {
            assert_eq!(host.refusal(command), "invalid_project_path", "{path}");
        }
    }
    assert_eq!(host.count(), 0);
    assert!(host.methods().is_empty());
}

#[test]
fn clone_accepts_network_transports_only() {
    for url in [
        "https://example.test/repo.git",
        "HTTP://example.test/repo",
        "ssh://git@example.test/repo.git",
        "git@example.test:owner/repo.git",
    ] {
        assert!(validate_clone_url(url).is_ok(), "{url}");
    }
    for url in [
        "",
        "--upload-pack=touch /tmp/x",
        "-u@host:path",
        "ext::sh -c id",
        "::repo",
        "user@host::repo",
        "file:///etc",
        "file:/etc",
        "/local/repo",
        "C:\\repo",
        "custom://example.test/repo",
        "example.test:repo",
    ] {
        let code = validate_clone_url(url).unwrap_err().code;
        assert_eq!(code, "invalid_clone_url", "{url}");
    }
}

#[test]
fn clone_registers_the_checkout_and_is_uncertain_after_a_failure() {
    let host = Host::new();
    let command = json!({ "kind": "clone", "parentPath": host.path(""), "name": "repo",
        "source": { "kind": "url", "url": "https://example.test/repo.git" } });
    let busy = |_: &str, _: &Value| Err(ProjectCommandError::new(429, "busy", "busy"));
    let (failed, effect) = host.run_with(command.clone(), busy);
    assert_eq!(failed.unwrap_err().code, "busy");
    assert!(effect);
    let path = host.path("repo");
    let (cloned, _) = host.run_with(command, |_, _| Ok(json!({ "path": path })));
    let project = cloned.unwrap().project.unwrap();
    assert_eq!(project["location"], derive_location(&path, cfg!(windows)));
}

#[test]
fn relocate_repairs_the_checkout_first_and_keeps_the_order() {
    let host = Host::new();
    host.seed(json!({}), 9);
    let before = host.row("p");
    let command = json!({ "kind": "relocate", "projectId": "p", "path": host.path("moved") });
    let refuse = |_: &str, _: &Value| Err(ProjectCommandError::new(400, "not_git", "not git"));
    let (refused, effect) = host.run_with(command.clone(), refuse);
    assert_eq!(refused.unwrap_err().code, "not_git");
    assert!(!effect);
    assert_eq!(host.row("p"), before);

    host.run(command).unwrap();
    let location = derive_location(&host.path("moved"), cfg!(windows));
    assert_eq!(host.row("p")["location"], location);
    assert_eq!(host.sort_order("p"), 9);
    let (method, payload) = host.calls.borrow().last().cloned().unwrap();
    assert_eq!(method, "relocateProject");
    assert_eq!(
        payload,
        json!({ "projectId": "p", "newLocation": location })
    );
}

#[test]
fn relocate_refuses_an_owned_folder_and_running_threads() {
    let host = Host::new();
    host.seed(json!({}), 0);
    let owned = json!({ "id": "q", "location": derive_location(&host.path("q"), cfg!(windows)) });
    host.seed(owned, 1);
    let relocate =
        |name: &str| json!({ "kind": "relocate", "projectId": "p", "path": host.path(name) });
    assert_eq!(host.refusal(relocate("q")), "project_location_conflict");
    host.thread("t", "working");
    assert_eq!(
        host.refusal(relocate("free")),
        "project_has_running_threads"
    );
    assert!(host.methods().is_empty());
}

#[test]
fn remove_stops_agents_before_the_rows_go_away() {
    let host = Host::new();
    host.seed(json!({}), 0);
    host.thread("a", "working");
    host.thread("b", "inactive");
    let stubborn = |method: &str, payload: &Value| {
        // The project's own small folder goes last, once nothing needs it.
        let gone = method == crate::native_supervisor::REMOVE_PROJECT_FOLDER;
        assert_eq!(host.row("p").is_null(), gone, "{method}");
        Ok(json!({ "confirmed": payload["threadId"] == "b" }))
    };
    let (removed, _) = host.run_with(json!({ "kind": "remove", "projectId": "p" }), stubborn);
    removed.unwrap();
    // An unconfirmed close gets one retry, then removal goes on.
    let mut methods = host.methods();
    assert_eq!(methods.pop().unwrap(), "removeProjectFolder");
    assert_eq!(methods, ["closeThreadConfirmed"; 3]);
    assert!(host.row("p").is_null());
    let missing = json!({ "kind": "remove", "projectId": "p" });
    assert_eq!(host.refusal(missing), "project_not_found");
}

fn seed_experiment(host: &Host) {
    let candidate = |id: &str, state: &str| {
        json!({ "threadId": id, "agentKind": "sample", "worktreeBranch": id,
            "worktreeOwnerToken": format!("token-{id}"), "worktreeState": state })
    };
    let record = |id: &str, project: &str| {
        json!({ "id": id, "projectId": project,
            "candidates": [candidate("a", "ready"), candidate("b", "removed")] })
    };
    let store = json!({ "version": 1, "state": { "experiments": {
        "mine": record("mine", "p"), "other": record("other", "q") } } });
    rusqlite::Connection::open(host.dir.path().join("state.sqlite"))
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO app_state(key,value) VALUES ('poracode-experiments-v1',?)",
            [store.to_string()],
        )
        .unwrap();
}

#[test]
fn remove_discards_the_projects_experiments_and_keeps_others() {
    let host = Host::new();
    host.seed(json!({}), 0);
    seed_experiment(&host);
    let command = json!({ "kind": "remove", "projectId": "p" });
    let locked = |method: &str, _: &Value| {
        Ok(if method == "removeExperimentWorktrees" {
            json!({ "candidates": [{ "error": "locked" }] })
        } else {
            json!({ "confirmed": true })
        })
    };
    let (failed, effect) = host.run_with(command.clone(), locked);
    assert_eq!(failed.unwrap_err().message, "locked");
    assert!(effect);
    assert!(!host.row("p").is_null());

    host.run(command).unwrap();
    let calls = host.calls.borrow();
    let (_, payload) = calls
        .iter()
        .rfind(|(method, _)| method == "removeExperimentWorktrees")
        .unwrap();
    assert_eq!(
        payload["candidates"],
        json!([{ "threadId": "a", "branch": "a", "ownerToken": "token-a" }])
    );
    let left = host
        .db
        .execute_op("experiment_snapshot", &json!({}))
        .unwrap();
    let left: Vec<&String> = left["records"].as_object().unwrap().keys().collect();
    assert_eq!(left, ["other"]);
    assert!(host.row("p").is_null());
}

#[test]
fn raw_project_rows_are_not_a_command() {
    let host = Host::new();
    let project = json!({ "id": "x", "name": "x", "createdAt": "x",
        "location": { "kind": "posix", "path": "/x" } });
    for kind in ["upsert", "create", "delete", ""] {
        host.refusal(json!({ "kind": kind, "project": project, "projectId": "x" }));
    }
    assert_eq!(host.count(), 0);
}

#[test]
fn locations_and_default_names_follow_the_host_platform() {
    let wsl = "\\\\wsl.localhost\\Ubuntu\\home\\me\\repo";
    for windows in [true, false] {
        assert_eq!(derive_location(wsl, windows)["linuxPath"], "/home/me/repo");
        assert!(validate_path(wsl, windows).is_ok());
    }
    assert!(validate_path("C:\\repo", true).is_ok());
    assert!(validate_path("C:\\repo", false).is_err());
    assert!(validate_path("C:repo", true).is_err());
    assert_eq!(derive_location("/work/repo", false)["kind"], "posix");
    assert_eq!(default_name("C:\\", true), "Project");
    assert_eq!(default_name("/", false), "Project");
    assert_eq!(default_name("/work/repo:fixture", false), "Project");
    assert_eq!(default_name("/work/repo/", false), "repo");
    let parent = derive_location("C:\\", true);
    assert_eq!(target_path("C:\\", "n", &parent), "C:\\n");
    assert_eq!(target_path("/", "n", &derive_location("/", false)), "/n");
}

#[test]
fn worktrees_are_not_prepared_for_a_project_being_removed() {
    let host = Host::new();
    host.seed(json!({}), 0);
    seed_experiment(&host);
    let requested = json!({ "candidates": [
        { "threadId": "a", "ownerToken": "token-a", "branch": "a" },
    ]});
    let prepare = || crate::experiment_guard::check_preparation(&host.db, &requested).is_ok();
    assert!(prepare());
    let during = std::cell::Cell::new(false);
    host.run_with(
        json!({ "kind": "remove", "projectId": "p" }),
        |method, _| {
            if method == "removeExperimentWorktrees" {
                during.set(prepare());
            }
            Ok(json!({ "confirmed": true, "candidates": [] }))
        },
    )
    .0
    .unwrap();
    assert!(!during.get());
}

#[test]
fn experiment_intents_are_refused_while_their_project_is_removed() {
    let host = Host::new();
    host.seed(json!({}), 0);
    seed_experiment(&host);
    let revision = host
        .db
        .execute_op("experiment_snapshot", &json!({}))
        .unwrap()["revision"]
        .clone();
    let intents = [
        json!({ "kind": "remove", "experimentId": "mine", "revision": revision,
            "candidateDisposition": "release" }),
        json!({ "kind": "replace", "experimentId": "mine", "revision": revision, "rows": [],
            "record": { "id": "mine", "projectId": "p", "candidates": [] } }),
        json!({ "kind": "create", "experimentId": "new", "threads": [],
            "record": { "id": "new", "projectId": "p", "candidates": [] } }),
    ];
    let status = |command: &Value, phase: &str| {
        let input = json!({ "command": command, "baseline": revision, "phase": phase,
            "now": "2026-01-01T00:00:00.000Z" });
        host.db.execute_op("experiment_intent", &input).unwrap()["status"].clone()
    };

    let removing = host.db.removals().remove_project("p");
    for command in &intents {
        for phase in ["preflight", "apply"] {
            assert_eq!(status(command, phase), "project_removing", "{command}");
        }
    }
    drop(removing);
    for command in &intents {
        assert_ne!(
            status(command, "preflight"),
            "project_removing",
            "{command}"
        );
    }
}

#[test]
fn other_clients_hide_a_projects_threads_before_its_agents_stop() {
    for fails in [false, true] {
        let host = Host::new();
        host.seed(json!({}), 0);
        seed_experiment(&host);
        host.thread("a", "idle");
        let (_, events) = host.events.subscribe();
        let changes = || -> Vec<(Value, bool)> {
            events
                .try_iter()
                .map(|(_, frame)| serde_json::from_str::<Value>(&frame).unwrap()["event"].clone())
                .filter(|event| event["type"] == "remote-threads-changed")
                .map(|event| (event["threadIds"].clone(), event["deleted"] == true))
                .collect()
        };
        let hidden = || !host.db.removals().pending_threads().is_empty();
        let during = RefCell::new(None);
        let reply = |method: &str, _: &Value| {
            if method == "closeThreadConfirmed" {
                during.replace(Some((changes(), hidden())));
            }
            Ok(if fails && method == "removeExperimentWorktrees" {
                json!({ "candidates": [{ "error": "locked" }] })
            } else {
                json!({ "confirmed": true })
            })
        };
        let command = json!({ "kind": "remove", "projectId": "p" });
        let (result, _) = host.run_with(command, reply);
        assert_eq!(result.is_err(), fails);
        let announced = (vec![(json!(["a"]), false)], true);
        assert_eq!(during.into_inner(), Some(announced));
        assert_eq!(changes(), [(json!(["a"]), !fails)]);
        assert!(!hidden(), "visible again once the command ends");
    }
}
