#![allow(clippy::expect_used)]

//! The controlled run against a scripted supervisor speaking the bridge protocol.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};

use poracode_framing::{FrameLimit, encode_json_frame};
use tempfile::TempDir;

use super::*;
use crate::auth::AuthStore;
use crate::native_supervisor::sessions::{
    THREAD_EXECUTION_CONTROL_VERSION, THREAD_EXECUTION_RESERVATION_VERSION,
};
use crate::supervisor_bridge::{SupervisorBridgeAddress, SupervisorBridgeClient};

#[derive(Clone, Copy, PartialEq)]
enum Script {
    /// The turn asks one question and completes once it is answered.
    Ask,
    /// The turn never ends.
    Hang,
    /// The turn completes, but the runtime cannot be proven gone.
    Unconfirmed,
}

type Calls = Arc<Mutex<Vec<(String, Value)>>>;

struct Fixture {
    service: HostAdminService,
    project_id: String,
    calls: Calls,
    // Dropped last: Windows cannot delete a folder with open files in it.
    _dir: TempDir,
}

fn read_frame(stream: &mut TcpStream) -> Option<Value> {
    let mut header = [0; 5];
    stream.read_exact(&mut header).ok()?;
    let size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
    let mut payload = vec![0; size as usize];
    stream.read_exact(&mut payload).ok()?;
    serde_json::from_slice(&payload).ok()
}

fn write_frame(stream: &mut TcpStream, value: &Value) {
    let frame = encode_json_frame(FrameLimit::new(1_000_000), value.to_string().as_bytes())
        .expect("encode frame");
    stream.write_all(&frame).expect("write frame");
}

fn status() -> Value {
    json!({
        "kind": "sample", "installed": true, "envKind": cfg!(windows).then_some("windows"),
        "authState": "authenticated",
        "capabilities": {
            "presentationModes": ["gui"], "supportsResume": true,
            "models": [{ "id": "m1", "label": "Model one" }], "efforts": ["low"],
        },
    })
}

fn publish(events: &EventBus, thread_id: &str, runtime: Value) {
    events.publish(json!({
        "type": "thread-runtime-events",
        "threadId": thread_id,
        "events": [runtime],
    }));
}

fn complete(events: &EventBus, thread_id: &str) {
    publish(
        events,
        thread_id,
        json!({ "type": "turn.completed", "turnId": "turn", "state": "completed" }),
    );
    events.publish(json!({
        "type": "thread-state", "threadId": thread_id, "status": "idle", "attention": "none",
    }));
}

fn supervise(listener: TcpListener, events: Arc<EventBus>, script: Script, calls: Calls) {
    let (mut stream, _) = listener.accept().expect("accept supervisor");
    let _hello = read_frame(&mut stream);
    write_frame(
        &mut stream,
        &json!({"kind": "hello", "protocolVersion": 1, "role": "supervisor"}),
    );
    let mut thread_id = String::new();
    while let Some(request) = read_frame(&mut stream) {
        let method = request["type"].as_str().unwrap_or_default().to_owned();
        let payload = request["payload"].clone();
        lock_mutex(&calls).push((method.clone(), payload.clone()));
        if let Some(id) = payload["threadId"].as_str() {
            thread_id = id.to_owned();
        }
        // Refuse the versions the real supervisor refuses.
        let version = match method.as_str() {
            "controlThreadExecution" => THREAD_EXECUTION_CONTROL_VERSION,
            "controlledThreadRequest" => CONTROLLED_THREAD_REQUEST_VERSION,
            _ => THREAD_EXECUTION_RESERVATION_VERSION,
        };
        if payload.get("version").is_some_and(|sent| *sent != version) {
            write_frame(
                &mut stream,
                &json!({ "replyTo": request["id"], "ok": false, "error": "Unsupported version." }),
            );
            continue;
        }
        let operation = payload["operationId"].as_str().unwrap_or("operation");
        let reply = |state: &str| json!({ "version": version, "state": state, "operationId": operation, "threadId": thread_id });
        let data = match (method.as_str(), payload["action"].as_str()) {
            ("probeSelectedAgent", _) => json!({
                "version": 1, "agentKind": "sample", "environment": "native", "status": status(),
            }),
            ("controlThreadExecution" | "reserveThreadExecution", Some("prepare")) => {
                reply("prepared")
            }
            ("controlThreadExecution" | "reserveThreadExecution", Some("cancel")) => {
                let mut cancelled = reply("cancelled");
                cancelled["confirmed"] = json!(script != Script::Unconfirmed);
                cancelled
            }
            ("controlThreadExecution", Some("start")) => {
                thread_id = payload["launch"]["threadId"]
                    .as_str()
                    .expect("launched thread")
                    .to_owned();
                publish(
                    &events,
                    &thread_id,
                    json!({ "type": "turn.started", "turnId": "turn" }),
                );
                publish(
                    &events,
                    &thread_id,
                    json!({ "type": "content.delta", "stream": "assistant_text",
                        "itemId": "answer", "delta": "Hello" }),
                );
                match script {
                    Script::Ask => publish(
                        &events,
                        &thread_id,
                        json!({ "type": "request.opened", "requestId": "question",
                            "requestType": "tool_user_input", "payload": { "summary": "Which?" } }),
                    ),
                    Script::Unconfirmed => complete(&events, &thread_id),
                    Script::Hang => {}
                }
                json!({ "state": "started" })
            }
            ("controlledThreadRequest", Some("qualify")) => reply("qualified"),
            ("controlledThreadRequest", Some("read")) => {
                let mut read = reply("read");
                read["request"] = json!({ "requestToken": "supervisor-token",
                    "requestType": "tool_user_input", "payload": { "summary": "Which?" } });
                read
            }
            ("controlledThreadRequest", Some("respond")) => {
                publish(
                    &events,
                    &thread_id,
                    json!({ "type": "request.resolved", "requestId": "question" }),
                );
                complete(&events, &thread_id);
                reply("responded")
            }
            ("readThreadBackgroundTasks", _) => json!([]),
            ("closeThreadConfirmed", _) => {
                json!({ "confirmed": script != Script::Unconfirmed })
            }
            _ => Value::Null,
        };
        write_frame(
            &mut stream,
            &json!({ "replyTo": request["id"], "ok": true, "data": data }),
        );
    }
}

fn fixture(script: Script) -> Fixture {
    let dir = TempDir::new().expect("tempdir");
    let base_dir = dir.path().join("data");
    std::fs::create_dir_all(&base_dir).expect("data dir");
    let project_dir = dir.path().join("project");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let db_path = base_dir.join("state.sqlite");
    let db = Arc::new(EmbeddedDb::open(&db_path).expect("db"));
    let settings = Arc::new(SettingsAuthority::open(&base_dir).expect("settings"));
    let auth = Arc::new(AuthStore::open(&base_dir.join("remote-access-auth.json")));
    let events = Arc::new(EventBus::new());
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind supervisor");
    let address = listener.local_addr().expect("supervisor address");
    let calls = Calls::default();
    let (supervised, recorded) = (Arc::clone(&events), Arc::clone(&calls));
    std::thread::spawn(move || supervise(listener, supervised, script, recorded));
    let bridge = SupervisorBridgeClient::connect(SupervisorBridgeAddress::Tcp(address), "test")
        .expect("connect supervisor");
    let service = HostAdminService::new(
        HostAdminConfig {
            base_dir,
            database_path: db_path,
            profile_namespace: "test-profile".to_owned(),
            http_base_url: None,
        },
        db,
        Some(settings),
        Some(auth),
        events,
        Some(Arc::new(bridge)),
    );
    let added = run(
        &service,
        14,
        json!({ "action": "projects-add", "path": project_dir.to_str().expect("utf8") }),
    );
    let project_id = added["project"]["id"].as_str().expect("project").to_owned();
    Fixture {
        _dir: dir,
        service,
        project_id,
        calls,
    }
}

fn request(
    service: &HostAdminService,
    version: u64,
    command: Value,
    guard: ActiveGuard<'_>,
) -> Value {
    service
        .execute_request(
            &json!({ "adminVersion": version, "command": command }),
            guard,
        )
        .expect("valid request envelope")["outcome"]
        .clone()
}

fn run(service: &HostAdminService, version: u64, command: Value) -> Value {
    let outcome = request(service, version, command, &|| Ok(()));
    assert_eq!(outcome["ok"], true, "unexpected error: {outcome}");
    outcome["data"].clone()
}

fn refusal(service: &HostAdminService, version: u64, command: Value) -> String {
    let outcome = request(service, version, command, &|| Ok(()));
    assert_eq!(outcome["ok"], false, "unexpected reply: {outcome}");
    outcome["error"].as_str().expect("error").to_owned()
}

fn prepare(fix: &Fixture) -> Value {
    json!({ "action": "run-prepare", "projectId": fix.project_id, "agentKind": "sample",
        "model": "m1", "prompt": "Say   hello\nplease" })
}

/// Start a prepared run on its own connection and read it to the end.
fn start_and_read(
    fix: &Fixture,
    run_id: &str,
    mut on_page: impl FnMut(&[Value]),
) -> (Value, Vec<Value>) {
    std::thread::scope(|scope| {
        let start = scope.spawn(|| {
            run(
                &fix.service,
                15,
                json!({ "action": "run-start", "runId": run_id }),
            )
        });
        let mut events = Vec::new();
        let mut cursor = 0;
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            assert!(Instant::now() < deadline, "run did not finish: {events:?}");
            let page = run(
                &fix.service,
                15,
                json!({ "action": "run-read", "runId": run_id, "cursor": cursor }),
            );
            cursor = page["nextCursor"].as_u64().expect("cursor");
            let new = page["events"].as_array().expect("events").clone();
            on_page(&new);
            events.extend(new);
            if page["finished"] == true {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        (start.join().expect("start request"), events)
    })
}

#[test]
fn an_interactive_run_answers_its_request_and_saves_a_session() {
    let fix = fixture(Script::Ask);
    let options = run(
        &fix.service,
        15,
        json!({ "action": "run-options", "projectId": fix.project_id, "agentKind": "sample" }),
    );
    assert_eq!(
        options["models"],
        json!([{ "id": "m1", "label": "Model one", "efforts": ["low"] }])
    );
    let prepared = run(
        &fix.service,
        22,
        json!({ "action": "run-interactive-prepare", "command": prepare(&fix) }),
    );
    let run_id = prepared["runId"].as_str().expect("run").to_owned();
    let thread_id = prepared["threadId"].as_str().expect("thread").to_owned();

    let mut answered = false;
    let (result, events) = start_and_read(&fix, &run_id, |page| {
        if answered || !page.iter().any(|event| event["type"] == "request.required") {
            return;
        }
        answered = true;
        let pending = run(
            &fix.service,
            22,
            json!({ "action": "run-request-read", "runId": run_id }),
        );
        assert_eq!(pending["request"]["payload"]["summary"], "Which?");
        let token = pending["request"]["requestToken"].clone();
        assert_ne!(token, "supervisor-token");
        let respond = json!({ "action": "run-request-respond", "runId": run_id,
            "requestToken": token, "response": { "optionId": "a" } });
        assert_eq!(run(&fix.service, 22, respond.clone())["responded"], true);
        assert!(refusal(&fix.service, 22, respond).contains("no longer pending"));
    });

    assert_eq!(result["result"]["state"], "completed", "{result}");
    assert_eq!(result["result"]["historyCommitted"], true);
    assert_eq!(result["result"]["retirementConfirmed"], true);
    assert_eq!(events.last(), Some(&result["result"]));
    assert!(
        events
            .iter()
            .any(|event| event["type"] == "text.delta" && event["text"] == "Hello")
    );
    let thread = fix.service.read_run_thread(&thread_id).expect("thread");
    assert_eq!(thread["title"], "Say hello please");
    assert_eq!(thread["config"]["model"], "m1");

    let cancel = json!({ "action": "run-cancel", "runId": run_id });
    assert_eq!(run(&fix.service, 15, cancel.clone())["retired"], true);
    assert_eq!(run(&fix.service, 15, cancel)["retired"], true);
    assert!(
        refusal(
            &fix.service,
            15,
            json!({ "action": "run-start", "runId": run_id })
        )
        .contains("Unknown or expired")
    );
}

#[test]
fn a_noninteractive_run_stops_at_the_first_request() {
    let fix = fixture(Script::Ask);
    let prepared = run(&fix.service, 15, prepare(&fix));
    let run_id = prepared["runId"].as_str().expect("run");
    let (result, events) = start_and_read(&fix, run_id, |_| {});
    assert_eq!(result["result"]["state"], "blocked");
    assert!(
        events
            .iter()
            .any(|event| event["type"] == "request.required")
    );
    assert!(
        refusal(
            &fix.service,
            22,
            json!({ "action": "run-request-read", "runId": run_id })
        )
        .contains("Unknown interactive")
    );
}

#[test]
fn a_caller_that_disconnects_cancels_and_retires_its_run() {
    let fix = fixture(Script::Hang);
    let prepared = run(&fix.service, 15, prepare(&fix));
    let run_id = prepared["runId"].as_str().expect("run");
    // Gone as soon as the provider was asked to start.
    let gone = || {
        let started = lock_mutex(&fix.calls)
            .iter()
            .any(|(_, payload)| payload["action"] == "start");
        if started {
            Err("closed".to_owned())
        } else {
            Ok(())
        }
    };
    let outcome = request(
        &fix.service,
        15,
        json!({ "action": "run-start", "runId": run_id }),
        &gone,
    );
    assert_eq!(outcome["ok"], false);
    let page = run(
        &fix.service,
        15,
        json!({ "action": "run-read", "runId": run_id, "cursor": 0 }),
    );
    let last = page["events"].as_array().and_then(|events| events.last());
    let last = last.expect("finished event");
    assert_eq!(last["state"], "cancelled", "{page}");
    assert_eq!(last["retirementConfirmed"], true);
    let actions: Vec<String> = lock_mutex(&fix.calls)
        .iter()
        .filter_map(|(_, payload)| payload["action"].as_str().map(str::to_owned))
        .collect();
    assert!(actions.contains(&"cancel".to_owned()), "{actions:?}");
}

#[test]
fn an_unconfirmed_retirement_blocks_the_run_and_its_cancellation() {
    let fix = fixture(Script::Unconfirmed);
    let prepared = run(&fix.service, 15, prepare(&fix));
    let run_id = prepared["runId"].as_str().expect("run");
    let (result, _) = start_and_read(&fix, run_id, |_| {});
    assert_eq!(result["result"]["state"], "blocked");
    assert_eq!(result["result"]["retirementConfirmed"], false);
    assert!(
        refusal(
            &fix.service,
            15,
            json!({ "action": "run-cancel", "runId": run_id })
        )
        .contains("not confirmed")
    );
}

#[test]
fn a_run_refuses_a_changed_selection_and_a_fifth_reservation() {
    let fix = fixture(Script::Hang);
    let prepared: Vec<Value> = (0..4)
        .map(|_| run(&fix.service, 15, prepare(&fix)))
        .collect();
    assert!(refusal(&fix.service, 15, prepare(&fix)).contains("Four CLI runs"));
    let settings = fix.service.require_settings().expect("settings");
    let sequence = settings.read_full().expect("snapshot").sequence;
    let patch = Map::from_iter([("disabledAgents".to_owned(), json!(["sample"]))]);
    fix.service
        .patch_settings(patch, sequence)
        .expect("disable");
    let started = run(
        &fix.service,
        15,
        json!({ "action": "run-start", "runId": prepared[0]["runId"] }),
    );
    assert_eq!(started["result"]["state"], "failed", "{started}");
    assert!(
        started["result"]["error"]
            .as_str()
            .is_some_and(|error| error.contains("changed"))
    );
    assert!(
        !lock_mutex(&fix.calls)
            .iter()
            .any(|(method, _)| method == "controlThreadExecution")
    );
}

#[test]
fn a_saved_session_is_continued_with_its_own_configuration() {
    let fix = fixture(Script::Ask);
    let events = EventBus::new();
    fix.service
        .db
        .upsert_thread(
            &json!({"id":"saved","projectId":fix.project_id,"title":"Saved",
                "agentKind":"sample","config":{"model":"m1"},"status":"inactive",
                "attention":"none","canResumeWithConfig":false,"archived":false,"done":false,
                "starred":false,"presentationMode":"gui",
                "sessionRef":{"providerSessionId":"session-1"},
                "createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"}),
            0,
            &events,
        )
        .expect("thread");
    let prepared = run(
        &fix.service,
        19,
        json!({ "action": "run-resume-prepare", "threadId": "saved", "prompt": "Go on" }),
    );
    assert_eq!(prepared["threadId"], "saved");
    let run_id = prepared["runId"].as_str().expect("run");
    let (result, _) = start_and_read(&fix, run_id, |_| {});
    assert_eq!(result["result"]["state"], "blocked", "{result}");
    let calls = lock_mutex(&fix.calls);
    let reserved = calls
        .iter()
        .find(|(method, _)| method == "reserveThreadExecution")
        .expect("reservation");
    let launch = calls
        .iter()
        .find(|(_, payload)| payload["action"] == "start")
        .expect("launch");
    assert_eq!(launch.1["operationId"], reserved.1["operationId"]);
    assert_eq!(
        launch.1["launch"]["sessionRef"]["providerSessionId"],
        "session-1"
    );
    assert_eq!(launch.1["launch"]["config"], json!({ "model": "m1" }));
}

/// The project folder holds two repositories and the owner can work with them.
fn with_repositories(mut fix: Fixture) -> Fixture {
    let project = fix._dir.path().join("project");
    for name in ["api", "web-app"] {
        let path = project.join(name);
        std::fs::create_dir(&path).expect("repository");
        crate::repositories::tests::git(&path, &["init", "--quiet", "-b", "main"]);
        std::fs::write(path.join("file"), "committed").expect("file");
        crate::repositories::tests::git(&path, &["add", "-A"]);
        crate::repositories::tests::git(&path, &["commit", "--quiet", "-m", "work"]);
    }
    let db = Arc::clone(&fix.service.db);
    let native = crate::native_supervisor::NativeSupervisor::new_direct(
        fix._dir.path().join("home"),
        Arc::clone(&db),
        Arc::clone(&fix.service.events),
        Arc::new(crate::scrollback::TerminalScrollbackPersistence::with_defaults(db)),
        Arc::new(poracode_supervisor::SupervisorSessionRegistry::new()),
    );
    fix.service = fix.service.with_native_supervisor(Arc::new(native));
    fix
}

#[test]
fn a_run_with_repositories_works_in_its_own_folder() {
    let fix = with_repositories(fixture(Script::Ask));
    let listed = run(
        &fix.service,
        25,
        json!({ "action": "run-repositories", "projectId": fix.project_id }),
    );
    assert_eq!(listed["repositories"]["layout"], "folder", "{listed}");
    let by_directory = run(
        &fix.service,
        25,
        json!({ "action": "run-repositories",
            "directory": fix._dir.path().join("project").to_str().expect("utf8") }),
    );
    assert_eq!(by_directory, listed);

    let tools = json!({ "action": "run-tool-events-prepare", "command": prepare(&fix) });
    let command = json!({ "action": "run-repositories-prepare", "command": tools,
        "repositories": [{ "repositoryId": "api", "baseBranch": "main" }] });
    assert!(
        fix.service
            .execute_request(&json!({ "adminVersion": 24, "command": command }), &|| Ok(
                ()
            ))
            .is_err()
    );
    let prepared = run(&fix.service, 25, command);
    assert_eq!(
        prepared["formatVersion"],
        HOST_RUN_TOOL_EVENT_FORMAT_VERSION
    );
    let (result, _) = start_and_read(&fix, prepared["runId"].as_str().expect("run"), |_| {});
    assert_eq!(result["result"]["state"], "blocked", "{result}");

    let thread = fix
        .service
        .read_run_thread(prepared["threadId"].as_str().expect("thread"))
        .expect("thread");
    let folder = Path::new(thread["worktreePath"].as_str().expect("folder"));
    assert!(folder.join("api/file").is_file());
    assert!(!folder.join("web-app").exists());
    assert!(thread["worktreeBranch"].is_string());
    let calls = lock_mutex(&fix.calls);
    let launch = calls
        .iter()
        .find(|(_, payload)| payload["action"] == "start")
        .expect("launch");
    assert_eq!(
        launch.1["launch"]["projectLocation"]["path"],
        thread["worktreePath"]
    );
}

#[test]
fn a_run_whose_repositories_cannot_be_used_starts_nothing() {
    let fix = with_repositories(fixture(Script::Ask));
    let prepared = run(
        &fix.service,
        25,
        json!({ "action": "run-repositories-prepare", "command": prepare(&fix),
            "repositories": [{ "repositoryId": "gone" }] }),
    );
    let started = run(
        &fix.service,
        15,
        json!({ "action": "run-start", "runId": prepared["runId"] }),
    );
    assert_eq!(started["result"]["state"], "failed", "{started}");
    assert!(
        !fix.service
            .db
            .thread_exists(prepared["threadId"].as_str().expect("thread"))
    );
    assert!(
        fix.service
            .db
            .worktree_repositories(None, Some(&fix.project_id))
            .expect("rows")
            .is_empty()
    );
    assert!(
        !lock_mutex(&fix.calls)
            .iter()
            .any(|(_, payload)| payload["action"] == "start")
    );
}
