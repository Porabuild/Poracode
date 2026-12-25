//! Threads that work in several repositories.

use std::path::Path;

use super::*;
use crate::native_supervisor::NativeSupervisor;
use crate::repositories::tests::{folder, git, make_repository, seed_project};

struct Threads {
    dir: TempDir,
    db: Arc<EmbeddedDb>,
    backend: Arc<MockBackend>,
    native: Arc<NativeSupervisor>,
    rx: Receiver<BusMessage>,
}

const FULL: &str = "never";

impl Threads {
    fn new(repositories: &[&str]) -> Self {
        let Harness {
            _dir: dir,
            db,
            events,
            scrollback,
            registry,
            backend,
            service,
            rx,
        } = Harness::new(Vec::new());
        let project = dir.path().join("acme-workspace");
        std::fs::create_dir(&project).expect("project");
        for name in repositories {
            let path = project.join(name);
            make_repository(&path);
            std::fs::write(path.join("file"), "x").expect("file");
            git(&path, &["add", "-A"]);
            git(&path, &["commit", "--quiet", "-m", "work"]);
        }
        seed_project(&db, "p", &project);
        let mut native = NativeSupervisor::new_direct(
            dir.path().to_path_buf(),
            Arc::clone(&db),
            events,
            scrollback,
            registry,
        );
        service.set_repositories(Arc::clone(&native.worktree_set));
        native.sessions_service = Arc::new(service);
        Self {
            dir,
            db,
            backend,
            native: Arc::new(native),
            rx,
        }
    }

    /// A thread folder with `api`.
    fn folder(&self) -> String {
        let made = self
            .native
            .run_repository_procedure(
                "createRepositoryWorktree",
                &json!({ "projectId": "p", "branch": "fix", "operationKey": "one",
                    "selections": [{ "repositoryId": "api", "baseBranch": "main" }] }),
            )
            .expect("owned")
            .expect("made");
        made["worktreePath"].as_str().expect("path").to_owned()
    }

    fn start(&self, id: &str, worktree: Option<&str>, approval: &str) -> Value {
        let now = "2026-01-01T00:00:00.000Z";
        let mut thread = json!({ "id": id, "projectId": "p", "title": "T",
            "agentKind": "codex", "config": {}, "status": "idle", "attention": "none",
            "presentationMode": "gui", "createdAt": now, "updatedAt": now });
        if let Some(path) = worktree {
            thread["worktreePath"] = json!(path);
            thread["worktreeBranch"] = json!("fix");
        }
        let row = json!({ "thread": thread, "sortOrder": 0 });
        self.db.execute_op("upsert_thread", &row).expect("thread");
        let mut payload = gui_start_payload(id, "codex", "hello");
        payload["projectLocation"] = folder(&self.dir.path().join("acme-workspace"));
        payload["config"]["approvalPolicy"] = json!(approval);
        payload["config"]["sandboxMode"] = json!("danger-full-access");
        payload["initialInstructions"] = json!("Be brief.");
        self.native
            .sessions_service
            .dispatch("startThread", &payload)
            .expect("start");
        thread
    }

    fn prompts(&self) -> String {
        format!("{:?}", self.backend.latest_handle().calls())
    }

    fn pending(&self, id: &str) -> Option<Value> {
        lock_unpoisoned(&self.native.sessions_service.inner.state)
            .sessions
            .get(id)?
            .pending_requests
            .values()
            .next()
            .map(|request| json!({ "id": request.request_id, "payload": request.payload }))
    }

    fn wait_pending(&self, id: &str) -> Value {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Some(request) = self.pending(id) {
                return request;
            }
            assert!(Instant::now() < deadline, "no request appeared");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn end_turn(&self, id: &str) {
        let turn = lock_unpoisoned(&self.native.sessions_service.inner.state).sessions[id]
            .active_turn_id
            .clone()
            .expect("turn");
        self.backend.latest_handle().sink.on_runtime_event(json!({
            "type": "turn.completed", "threadId": id, "turnId": turn, "state": "completed" }));
    }

    fn events(&self) -> Vec<Value> {
        let mut out = Vec::new();
        while let Ok(message) = self.rx.try_recv() {
            match message {
                BusMessage::Shared(_, event)
                | BusMessage::Desktop(_, event)
                | BusMessage::TerminalOutput(event) => out.push(Arc::unwrap_or_clone(event)),
            }
        }
        out
    }
}

#[test]
fn a_thread_with_one_repository_is_told_nothing_new() {
    let single = Threads::new(&[""]);
    single.start("t", None, FULL);
    let told = single.prompts();
    let bare = Harness::new(Vec::new());
    let mut payload = gui_start_payload("t", "codex", "hello");
    payload["projectLocation"] = folder(&single.dir.path().join("acme-workspace"));
    payload["config"]["approvalPolicy"] = json!(FULL);
    payload["config"]["sandboxMode"] = json!("danger-full-access");
    payload["initialInstructions"] = json!("Be brief.");
    bare.service
        .dispatch("startThread", &payload)
        .expect("start");
    let same = |calls: String, id: &str| calls.replace(id, "turn");
    let turn = |service: &ThreadSessionService| {
        lock_unpoisoned(&service.inner.state).sessions["t"]
            .active_turn_id
            .clone()
            .expect("turn")
    };
    assert_eq!(
        same(told, &turn(&single.native.sessions_service)),
        same(
            format!("{:?}", bare.backend.latest_handle().calls()),
            &turn(&bare.service)
        )
    );
}

#[test]
fn the_first_prompt_names_the_repositories_of_the_thread() {
    let threads = Threads::new(&["api", "web-app"]);
    let folder = threads.folder();
    threads.start("t", Some(&folder), FULL);
    let told = threads.prompts();
    assert!(told.contains("- api: folder"), "{told}");
    assert!(told.contains("branch fix"), "{told}");
    assert!(told.contains("Not in this thread: web-app"), "{told}");
    assert!(told.contains("Be brief."), "{told}");
}

#[test]
fn the_user_decides_about_a_repository_the_agent_asks_for() {
    let threads = Threads::new(&["api", "web-app"]);
    let folder = threads.folder();
    let thread = threads.start("t", Some(&folder), "on-request");
    let ask = || {
        threads
            .native
            .add_repository_for_agent(&thread, "web-app", None, "The button lives there.")
    };
    let answered = |choice: &str| {
        std::thread::scope(|scope| {
            let asked = scope.spawn(ask);
            let request = threads.wait_pending("t");
            let details = &request["payload"]["details"];
            assert_eq!(details["kind"], "add_repository");
            assert_eq!(details["repositoryId"], "web-app");
            assert_eq!(details["name"], "web-app");
            assert_eq!(details["reason"], "The button lives there.");
            if choice == "end" {
                threads.end_turn("t");
            } else {
                threads
                    .native
                    .sessions_service
                    .dispatch(
                        "resolveThreadServerRequest",
                        &json!({ "threadId": "t", "requestId": request["id"],
                            "method": "tool_call_approval", "response": { "optionId": choice } }),
                    )
                    .expect("answered");
            }
            asked.join().expect("thread")
        })
    };
    let checkout = Path::new(&folder).join("web-app");
    let refused = answered("deny").expect_err("denied");
    assert!(refused.contains("did not allow"), "{refused}");
    assert!(!checkout.exists());
    let added = answered("allow").expect("added");
    assert_eq!(added["folder"], *checkout.to_string_lossy());
    assert_eq!(added["branch"], "fix");
    assert!(checkout.join("file").exists());
    assert!(threads.pending("t").is_none());
    let outcomes: Vec<Value> = threads
        .events()
        .iter()
        .flat_map(|event| match event["events"].as_array() {
            Some(batch) => batch.clone(),
            None => vec![event.get("event").unwrap_or(event).clone()],
        })
        .filter(|event| event["type"] == "request.resolved")
        .map(|event| event["outcome"].clone())
        .collect();
    assert_eq!(outcomes, [json!("declined"), json!("accepted")]);
    // Asking again is answered without the user.
    assert_eq!(ask().expect("known")["outcome"], "already_in_thread");
    let unknown = threads
        .native
        .add_repository_for_agent(&thread, "../secret", None, "x")
        .expect_err("unknown");
    assert!(unknown.contains("web-app"), "{unknown}");
}

#[test]
fn a_question_ends_with_its_turn() {
    let threads = Threads::new(&["api", "web-app"]);
    let folder = threads.folder();
    let thread = threads.start("t", Some(&folder), "on-request");
    std::thread::scope(|scope| {
        let asked = scope.spawn(|| {
            threads
                .native
                .add_repository_for_agent(&thread, "web-app", None, "Needed.")
        });
        threads.wait_pending("t");
        threads.end_turn("t");
        let error = asked.join().expect("thread").expect_err("unanswered");
        assert!(error.contains("did not answer"), "{error}");
    });
    assert!(!Path::new(&folder).join("web-app").exists());
}

#[test]
fn a_thread_with_full_access_adds_without_asking_and_shows_it() {
    let threads = Threads::new(&["api", "web-app"]);
    let folder = threads.folder();
    let thread = threads.start("t", Some(&folder), FULL);
    threads
        .native
        .add_repository_for_agent(&thread, "web-app", None, "The button lives there.")
        .expect("added");
    let shown = threads.events().iter().any(|event| {
        event
            .to_string()
            .contains("Added web-app to this thread: The button lives there.")
    });
    assert!(shown);
    // It learned the folder from the answer.
    let owed = lock_unpoisoned(&threads.native.sessions_service.inner.state).sessions["t"]
        .repository_note
        .clone();
    assert_eq!(owed, None);
}

#[test]
fn an_agent_learns_of_repositories_the_user_added_with_its_next_prompt() {
    let threads = Threads::new(&["api", "web-app"]);
    let folder = threads.folder();
    threads.start("t", Some(&folder), FULL);
    threads.end_turn("t");
    threads
        .native
        .run_repository_procedure(
            "addWorktreeRepositories",
            &json!({ "projectId": "p", "worktreePath": folder, "operationKey": "two",
                "selections": [{ "repositoryId": "web-app", "baseBranch": "main" }] }),
        )
        .expect("owned")
        .expect("added");
    let say = |prompt: &str| {
        threads
            .native
            .sessions_service
            .dispatch(
                "sendThreadInput",
                &json!({ "threadId": "t", "prompt": prompt, "config": {} }),
            )
            .expect("sent");
        let calls = threads.backend.latest_handle().calls();
        let last = format!("{:?}", calls.last().expect("call"));
        threads.end_turn("t");
        last
    };
    // A command that takes no text keeps it exact, so the note waits.
    assert!(!say("/own-command").contains("user added repositories"));
    let told = say("go on");
    assert!(told.contains("user added repositories"), "{told}");
    assert!(told.contains("- web-app: folder"), "{told}");
    assert!(!say("more").contains("user added repositories"));
}
