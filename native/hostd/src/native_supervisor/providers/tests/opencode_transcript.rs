//! OpenCode context usage, compaction, operation, error and sub-agent rows.
//! The events are the ones the OpenCode 2.x server sends.

use std::net::TcpListener;

use super::super::*;

#[derive(Default)]
struct Sink(Mutex<Vec<Value>>);

impl Sink {
    fn take(&self) -> Vec<Value> {
        std::mem::take(&mut *lock_unpoisoned(&self.0))
    }
}

impl ProviderEventSink for Sink {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.0).push(event);
    }
}

/// The thread's session `parent`, dispatched the way the event loop does it.
struct Rig {
    transcript: OpenCodeTranscript,
    mapper: CanonicalTurnMapper,
    sink: Sink,
}

impl Rig {
    fn new() -> Self {
        Self {
            transcript: OpenCodeTranscript::new("parent", "thread"),
            mapper: CanonicalTurnMapper::new("thread"),
            sink: Sink::default(),
        }
    }

    fn root(&mut self, kind: &str, data: Value) -> Vec<Value> {
        let event = OpenCodeEvent {
            kind,
            id: Some("evt-1"),
            data: &data,
        };
        match kind {
            "session.step.failed" => {
                self.transcript.end_step(&data, "thread", &self.sink);
                self.transcript
                    .errors
                    .step_failed(&data, &mut self.mapper, &self.sink);
            }
            _ => {
                self.transcript
                    .handle("parent", event, &mut self.mapper, &self.sink);
            }
        }
        self.sink.take()
    }

    fn child(&mut self, session: &str, kind: &str, data: Value) -> Vec<Value> {
        let event = OpenCodeEvent {
            kind,
            id: Some("evt-child"),
            data: &data,
        };
        self.transcript
            .subagents
            .child_event(session, event, &self.sink);
        self.sink.take()
    }

    /// Starts a launch call and the child session it opens.
    fn launch(&mut self, tool: &str, child: &str) -> String {
        let started = self.root("session.tool.input.started", launch_data(tool, "subagent"));
        self.child(
            child,
            "session.created",
            json!({"sessionID":child,"parentID":"parent"}),
        );
        item_id(&started[0])
    }

    fn link(&mut self, tool: &str, child: &str) -> Vec<Value> {
        let mut data = launch_data(tool, "subagent");
        data["metadata"] = json!({"sessionID":child});
        self.root("session.tool.progress", data)
    }

    /// The launch call's result: it returns while the child keeps working.
    fn returned(&mut self, tool: &str, child: &str, status: Option<&str>) -> Vec<Value> {
        let mut data = launch_data(tool, "subagent");
        data["content"] = json!([{"type":"text","text":"Working in the background."}]);
        data["metadata"] = json!({"sessionID":child,"status":status});
        self.root("session.tool.success", data)
    }
}

fn launch_data(tool: &str, name: &str) -> Value {
    json!({"sessionID":"parent","assistantMessageID":"message","id":tool,"name":name})
}

fn child_read(child: &str) -> Value {
    json!({"sessionID":child,"assistantMessageID":"child-message","id":"read","name":"read"})
}

fn report(child: &str, ordinal: u64, text: &str) -> Value {
    json!({"sessionID":child,"assistantMessageID":"child-report","ordinal":ordinal,"text":text})
}

fn item_id(event: &Value) -> String {
    event["itemId"].as_str().expect("item id").to_owned()
}

fn row<'a>(events: &'a [Value], kind: &str, item: &str) -> &'a Value {
    events
        .iter()
        .find(|event| event["type"] == kind && event["itemId"] == item)
        .unwrap_or_else(|| panic!("no {kind} for {item} in {events:?}"))
}

#[test]
fn compaction_shows_a_row_and_settles_it() {
    let mut rig = Rig::new();
    let opened = rig.root(
        "session.compaction.started",
        json!({"sessionID":"parent","reason":"manual"}),
    );
    assert_eq!(opened[0]["itemType"], "tool_call");
    assert_eq!(
        opened[0]["payload"],
        json!({"name":"ContextCompaction","status":"running","args":{"trigger":"manual"}})
    );
    assert!(
        rig.root("session.compaction.delta", json!({"text":"partial"}))
            .is_empty()
    );
    let closed = rig.root(
        "session.compaction.ended",
        json!({"sessionID":"parent","reason":"manual","text":"summary"}),
    );
    assert_eq!(closed[0]["itemId"], opened[0]["itemId"]);
    assert_eq!(
        closed[0]["payload"],
        json!({"name":"ContextCompaction","status":"success",
            "args":{"trigger":"manual"},"result":"summary"})
    );
    // An end without a start has no row to settle.
    assert!(
        rig.root("session.compaction.ended", json!({"text":"again"}))
            .is_empty()
    );
}

#[test]
fn a_compaction_that_fails_or_is_cut_off_is_a_failed_row() {
    let mut rig = Rig::new();
    rig.root("session.compaction.started", json!({"reason":"auto"}));
    let failed = rig.root(
        "session.compaction.failed",
        json!({"reason":"auto","error":{"type":"test","message":"failed"}}),
    );
    assert_eq!(failed[0]["payload"]["name"], "Compaction failed");
    assert_eq!(failed[0]["payload"]["status"], "error");
    assert_eq!(failed[0]["payload"]["result"], "failed");

    rig.root("session.compaction.started", json!({}));
    rig.transcript.end_turn(&rig.mapper, &rig.sink);
    let closed = rig.sink.take();
    assert_eq!(
        closed[0]["payload"],
        json!({"name":"Compaction failed","status":"error"})
    );
}

#[test]
fn a_user_shell_command_is_a_row_that_outlives_the_turn() {
    let mut rig = Rig::new();
    let shell = json!({"id":"sh_1","command":"ls","status":"running"});
    let started = rig.root("session.shell.started", json!({"shell":shell}));
    assert_eq!(started[0]["itemId"], "opencode-shell-sh_1");
    assert_eq!(started[0]["payload"]["status"], "running");
    assert_eq!(started[0]["payload"]["args"], json!({"command":"ls"}));
    rig.transcript.end_turn(&rig.mapper, &rig.sink);
    assert!(rig.sink.take().is_empty());

    let ended = rig.root(
        "session.shell.ended",
        json!({"shell":{"id":"sh_1","command":"ls","status":"exited","exit":0},
            "output":{"output":"a.txt","cursor":5,"size":5,"truncated":false}}),
    );
    assert_eq!(ended.len(), 1);
    assert_eq!(ended[0]["type"], "item.completed");
    assert_eq!(ended[0]["payload"]["status"], "success");
    assert_eq!(ended[0]["payload"]["result"], "a.txt");
}

#[test]
fn settling_from_outside_closes_open_rows_and_never_waits_for_a_busy_reader() {
    let mut rig = Rig::new();
    rig.root("session.shell.started", json!({"shell":{"id":"sh_1"}}));
    let transcript = Mutex::new(rig.transcript);
    {
        let _reader = lock_unpoisoned(&transcript);
        settle_opencode_transcript(&transcript, "thread", &rig.sink);
        assert!(rig.sink.take().is_empty());
    }
    assert!(!lock_unpoisoned(&transcript).settled);
    settle_opencode_transcript(&transcript, "thread", &rig.sink);
    assert!(lock_unpoisoned(&transcript).settled);
    let closed = rig.sink.take();
    assert_eq!(closed.len(), 1);
    assert_eq!(closed[0]["itemId"], "opencode-shell-sh_1");
    settle_opencode_transcript(&transcript, "thread", &rig.sink);
    assert!(rig.sink.take().is_empty());
}

#[test]
fn shell_events_tolerate_missing_fields() {
    let mut rig = Rig::new();
    assert!(rig.root("session.shell.started", json!({})).is_empty());
    assert!(
        rig.root("session.shell.ended", json!({"shell":{"command":"ls"}}))
            .is_empty()
    );
    // An end without a start still shows the whole row, as a failure.
    let ended = rig.root(
        "session.shell.ended",
        json!({"shell":{"id":"sh_2","status":"killed"}}),
    );
    assert_eq!(ended[0]["type"], "item.started");
    assert_eq!(ended[1]["payload"]["status"], "error");
    assert!(ended[1]["payload"].get("result").is_none());

    rig.root("session.shell.started", json!({"shell":{"id":"sh_3"}}));
    rig.transcript.close(&rig.mapper, &rig.sink);
    let closed = rig.sink.take();
    assert_eq!(closed[0]["itemId"], "opencode-shell-sh_3");
    assert_eq!(closed[0]["payload"]["status"], "error");
}

#[test]
fn a_skill_activation_is_a_skill_row() {
    let mut rig = Rig::new();
    let events = rig.root(
        "session.skill.activated",
        json!({"sessionID":"parent","id":"skill_1","name":"research","text":"Instructions"}),
    );
    assert_eq!(events[0]["itemId"], "opencode-skill-evt-1");
    assert_eq!(
        events[0]["payload"],
        json!({"name":"Skill","args":{"skill":"research"},"status":"success",
            "result":"Instructions"})
    );
    assert_eq!(events[1]["type"], "item.completed");
    assert!(rig.root("session.skill.activated", json!({})).is_empty());
}

#[test]
fn a_failed_step_shows_one_error_per_turn() {
    let mut rig = Rig::new();
    let error = json!({"error":{"type":"ProviderAuthError","message":"auth expired"}});
    let events = rig.root("session.step.failed", error.clone());
    assert_eq!(
        events,
        [json!({"type":"error","threadId":"thread","message":"auth expired"})]
    );
    // The execution reports the same crash.
    rig.transcript
        .errors
        .show(&error["error"], &rig.mapper, &rig.sink);
    assert!(rig.sink.take().is_empty());
    rig.transcript.errors.reset();
    assert_eq!(rig.root("session.step.failed", error).len(), 1);
}

#[test]
fn an_aborted_step_closes_its_rows_without_an_error() {
    let mut rig = Rig::new();
    rig.mapper.emit_text_delta(&rig.sink, "partial");
    rig.sink.take();
    let events = rig.root(
        "session.step.failed",
        json!({"error":{"type":"aborted","message":"Step interrupted"}}),
    );
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["type"], "item.completed");
}

#[test]
fn errors_without_a_message_still_read() {
    for (error, expected) in [
        (json!({"type":"RateLimit"}), "RateLimit"),
        (json!("boom"), "boom"),
        (json!({"message":7}), "OpenCode session error"),
        (Value::Null, "OpenCode session error"),
    ] {
        assert_eq!(opencode_error_text(&error), expected);
    }
}

#[test]
fn a_scheduled_retry_is_a_warning_and_keeps_the_error_for_later() {
    let mut rig = Rig::new();
    let retry = json!({"attempt":2,"error":{"type":"RateLimit","message":"slow down"}});
    assert_eq!(
        rig.root("session.retry.scheduled", retry.clone()),
        [json!({"type":"warning","threadId":"thread","message":"slow down"})]
    );
    assert_eq!(rig.root("session.step.failed", retry)[0]["type"], "error");
}

#[test]
fn a_child_streams_under_its_launch_once_it_is_named() {
    let mut rig = Rig::new();
    let parent = rig.launch("tool", "child");
    let mut called = launch_data("tool", "subagent");
    called["input"] = json!({"description":"Explore","prompt":"Look around"});
    let called = rig.root("session.tool.called", called);
    assert_eq!(called[0]["payload"]["name"], "Agent");
    assert_eq!(called[0]["payload"]["title"], "Explore");
    assert_eq!(called[0]["payload"]["isSubAgent"], true);

    let early = json!({"sessionID":"child","delta":"Child output"});
    assert!(rig.child("child", "session.text.delta", early).is_empty());
    let flushed = rig.link("tool", "child");
    assert!(
        flushed
            .iter()
            .any(|event| event["type"] == "item.started" && event["parentItemId"] == *parent)
    );
    assert!(flushed.iter().any(|event| event["delta"] == "Child output"));
    let progress = row(&flushed, "item.updated", &parent);
    assert_eq!(progress["payload"]["progress"], json!({"stepCount":1}));

    let read = rig.child("child", "session.tool.input.started", child_read("child"));
    assert!(
        read.iter()
            .any(|event| event["type"] == "item.started" && event["parentItemId"] == *parent)
    );
    let progress = row(&read, "item.updated", &parent);
    assert_eq!(
        progress["payload"]["progress"],
        json!({"stepCount":2,"lastToolName":"read"})
    );
    // The child's turn never ends the thread's turn or counts as its usage.
    let ended = rig.child("child", "session.step.ended", json!({"tokens":{"input":9}}));
    assert!(ended.iter().all(|event| event["type"] == "item.completed"));
}

#[test]
fn a_launch_row_stays_running_until_its_child_succeeds() {
    let mut rig = Rig::new();
    let parent = rig.launch("tool", "child");
    rig.link("tool", "child");
    let returned = rig.returned("tool", "child", Some("running"));
    assert!(
        returned
            .iter()
            .all(|event| event["type"] != "item.completed")
    );
    let held = row(&returned, "item.updated", &parent);
    assert_eq!(held["payload"]["status"], "running");
    assert_eq!(held["payload"]["subAgentBackground"], true);
    assert!(held["payload"].get("result").is_none());

    // The turn that launched it ends; the row does not.
    rig.transcript.end_turn(&rig.mapper, &rig.sink);
    assert!(rig.sink.take().is_empty());

    rig.child("child", "session.tool.input.started", child_read("child"));
    rig.child(
        "child",
        "session.text.ended",
        report("child", 1, "Ship it."),
    );
    rig.child(
        "child",
        "session.text.ended",
        report("child", 0, "## Report"),
    );
    let settled = rig.child("child", "session.execution.succeeded", json!({}));
    let done = row(&settled, "item.completed", &parent);
    assert_eq!(done["payload"]["status"], "success");
    assert_eq!(done["payload"]["subAgentStatus"], "completed");
    assert_eq!(done["payload"]["subAgentBackground"], true);
    assert_eq!(done["payload"]["result"], "## Report\n\nShip it.");
    assert_eq!(settled.last(), Some(done));
    assert!(
        rig.child("child", "session.execution.succeeded", json!({}))
            .is_empty()
    );
}

#[test]
fn a_launch_that_waited_completes_with_its_call() {
    let mut rig = Rig::new();
    let parent = rig.launch("tool", "child");
    rig.link("tool", "child");
    let returned = rig.returned("tool", "child", Some("completed"));
    let done = row(&returned, "item.completed", &parent);
    assert_eq!(done["payload"]["status"], "success");
    assert_eq!(done["payload"]["result"], "Working in the background.");
    assert!(done["payload"].get("subAgentBackground").is_none());

    // The run can also end before the call returns.
    let parent = rig.launch("second", "other");
    rig.link("second", "other");
    rig.child("other", "session.execution.started", json!({}));
    rig.child("other", "session.text.ended", report("other", 0, "Report"));
    rig.child("other", "session.execution.succeeded", json!({}));
    let returned = rig.returned("second", "other", None);
    let done = row(&returned, "item.completed", &parent);
    assert_eq!(done["payload"]["subAgentStatus"], "completed");
    assert_eq!(done["payload"]["result"], "Report");

    // Without a named child there is nothing to wait for.
    rig.root("session.tool.input.started", launch_data("third", "task"));
    let mut data = launch_data("third", "task");
    data["content"] = json!([{"type":"text","text":"done"}]);
    let returned = rig.root("session.tool.success", data);
    assert_eq!(returned[0]["type"], "item.completed");
    assert_eq!(returned[0]["payload"]["result"], "done");
}

#[test]
fn a_child_run_that_fails_or_is_interrupted_marks_its_launch() {
    let mut rig = Rig::new();
    let failed = rig.launch("tool", "child");
    rig.returned("tool", "child", None);
    let settled = rig.child(
        "child",
        "session.execution.failed",
        json!({"error":{"type":"provider_error","message":"Rate limit reached"}}),
    );
    let done = row(&settled, "item.completed", &failed);
    assert_eq!(done["payload"]["status"], "error");
    assert_eq!(done["payload"]["subAgentStatus"], "failed");
    assert_eq!(done["payload"]["result"], "Rate limit reached");

    let stopped = rig.launch("second", "other");
    rig.returned("second", "other", None);
    let settled = rig.child("other", "session.execution.interrupted", json!({}));
    let done = row(&settled, "item.completed", &stopped);
    assert_eq!(done["payload"]["subAgentStatus"], "cancelled");
    assert_eq!(
        done["payload"]["result"],
        json!({"error":"Interrupted: agent session ended before completion."})
    );
}

#[test]
fn teardown_closes_child_rows_before_their_launch() {
    let mut rig = Rig::new();
    let parent = rig.launch("tool", "child");
    rig.returned("tool", "child", None);
    rig.child("child", "session.tool.input.started", child_read("child"));
    rig.transcript.close(&rig.mapper, &rig.sink);
    let closed = rig.sink.take();
    assert_eq!(closed[0]["type"], "item.completed");
    assert_eq!(closed[0]["payload"]["status"], "error");
    let done = row(&closed, "item.completed", &parent);
    assert_eq!(done["payload"]["subAgentStatus"], "cancelled");
    assert_eq!(closed.last(), Some(done));
    // What the child still reports afterwards is dropped.
    assert!(
        rig.child("child", "session.text.delta", json!({"delta":"late"}))
            .is_empty()
    );
}

#[test]
fn a_follow_up_finishes_the_earlier_launch_of_the_same_child() {
    let mut rig = Rig::new();
    let first = rig.launch("tool", "child");
    rig.returned("tool", "child", None);
    rig.child(
        "child",
        "session.text.ended",
        report("child", 0, "Round one"),
    );
    let second = item_id(
        &rig.root(
            "session.tool.input.started",
            launch_data("next", "subagent"),
        )[0],
    );
    rig.link("next", "child");
    let returned = rig.returned("next", "child", None);
    let done = row(&returned, "item.completed", &first);
    assert_eq!(done["payload"]["result"], "Round one");
    assert_eq!(
        row(&returned, "item.updated", &second)["payload"]["status"],
        "running"
    );
}

#[test]
fn a_nested_launch_keeps_its_rows_inside_its_parent() {
    let mut rig = Rig::new();
    let parent = rig.launch("tool", "child");
    rig.returned("tool", "child", None);
    let mut start = launch_data("inner", "subagent");
    start["sessionID"] = json!("child");
    let started = rig.child("child", "session.tool.input.started", start.clone());
    let nested = item_id(&started[0]);
    assert_eq!(started[0]["parentItemId"], *parent);
    rig.child(
        "grandchild",
        "session.created",
        json!({"sessionID":"grandchild","parentID":"child"}),
    );
    start["metadata"] = json!({"sessionID":"grandchild"});
    rig.child("child", "session.tool.success", start);
    let read = rig.child(
        "grandchild",
        "session.tool.input.started",
        child_read("grandchild"),
    );
    assert!(
        read.iter()
            .any(|event| event["type"] == "item.started" && event["parentItemId"] == *nested)
    );
    let done = rig.child("grandchild", "session.execution.succeeded", json!({}));
    assert_eq!(
        row(&done, "item.completed", &nested)["payload"]["subAgentStatus"],
        "completed"
    );
}

#[test]
fn a_launch_call_that_never_returns_fails_with_the_turn() {
    let mut rig = Rig::new();
    let parent = rig.launch("tool", "child");
    rig.transcript.end_turn(&rig.mapper, &rig.sink);
    let closed = rig.sink.take();
    let done = row(&closed, "item.completed", &parent);
    assert_eq!(done["payload"]["status"], "error");
    assert_eq!(
        done["payload"]["errorMessage"],
        "Tool execution ended without a result."
    );
}

#[test]
fn only_launch_tools_with_an_id_become_launch_rows() {
    let mut rig = Rig::new();
    for data in [
        launch_data("tool", "bash"),
        json!({"sessionID":"parent","name":"subagent"}),
        json!({"sessionID":"parent","id":"nameless"}),
    ] {
        let event = OpenCodeEvent {
            kind: "session.tool.input.started",
            id: None,
            data: &data,
        };
        assert!(
            !rig.transcript
                .subagents
                .tool_event("parent", event, &mut rig.mapper, &rig.sink)
        );
    }
    assert!(rig.sink.take().is_empty());
    // Events of a session nothing created or launched show nothing.
    assert!(
        rig.child("stranger", "session.text.delta", json!({"delta":"x"}))
            .is_empty()
    );
}

#[test]
fn step_usage_adds_up_the_token_counts() {
    let tokens = json!({"input":10995,"output":2,"reasoning":51,"cache":{"read":0,"write":0}});
    assert_eq!(
        opencode_step_usage(&tokens, Some(1_000_000)),
        Some(
            json!({"usedTokens":11048,"maxTokens":1_000_000,"breakdown":[
                {"id":"input","label":"Input","tokens":10995},
                {"id":"output","label":"Output","tokens":2},
                {"id":"reasoning","label":"Reasoning","tokens":51},
            ]})
        )
    );
    let bad = json!({"input":"10","output":-1,"cache":7});
    assert_eq!(opencode_step_usage(&bad, None), None);
    assert_eq!(
        opencode_step_usage(&bad, Some(2_000)),
        Some(json!({"maxTokens":2_000}))
    );
    assert_eq!(opencode_step_usage(&Value::Null, Some(2_000)), None);
}

#[test]
fn catalog_limits_skip_models_without_a_window() {
    let catalog = json!({"data":[
        {"providerID":"opencode-go","id":"flash","limit":{"context":1_000_000,"output":64_000}},
        {"providerID":"a","id":"zero","limit":{"context":0}},
        {"providerID":"a","id":"none"},
        {"id":"unowned","limit":{"context":5}},
    ]});
    assert_eq!(
        opencode_context_limits(&catalog),
        HashMap::from([("opencode-go/flash".to_owned(), 1_000_000)])
    );
    assert!(opencode_context_limits(&json!({"data":"nope"})).is_empty());
}

/// Answers one request with `body` and returns its request line.
fn serve_once(listener: TcpListener, status: &'static str, body: String) -> JoinHandle<String> {
    thread::spawn(move || {
        let (stream, _) = listener.accept().expect("accept");
        let mut reader = BufReader::new(&stream);
        let mut request = String::new();
        reader.read_line(&mut request).expect("request line");
        let mut header = String::new();
        while reader.read_line(&mut header).expect("header") > 2 {
            header.clear();
        }
        write!(
            &stream,
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .expect("response");
        request.trim().to_owned()
    })
}

fn context_for(listener: &TcpListener, sink: Arc<Sink>) -> Arc<OpenCodeContext> {
    let address = listener.local_addr().expect("address");
    OpenCodeContext::new("thread", "/repo a", &OpenCodeClient::new(address), sink)
}

#[test]
fn the_catalog_window_is_announced_and_stamped_on_step_usage() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind");
    let sink = Arc::new(Sink::default());
    let context = context_for(&listener, sink.clone());
    let server = serve_once(
        listener,
        "200 OK",
        json!({"data":[{"providerID":"p","id":"m","limit":{"context":400_000}}]}).to_string(),
    );
    context.select_model("p/m", Some(128_000));
    assert_eq!(
        server.join().expect("server"),
        "GET /api/model?location%5Bdirectory%5D=%2Frepo%20a HTTP/1.1"
    );
    context.close();
    assert_eq!(
        sink.take(),
        [json!({"type":"context.updated","threadId":"thread","usage":{"maxTokens":400_000}})]
    );
    // The catalog is cached and an unchanged window is not announced again.
    context.select_model("p/m", Some(128_000));
    context.step_ended(&json!({"tokens":{"input":10,"output":1}}));
    let events = sink.take();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["usage"]["usedTokens"], 11);
    assert_eq!(events[0]["usage"]["maxTokens"], 400_000);
    // A model the catalog does not list uses the thread's configured size.
    context.select_model("p/other", Some(128_000));
    assert_eq!(sink.take()[0]["usage"], json!({"maxTokens":128_000}));
}

#[test]
fn a_failed_catalog_read_falls_back_to_the_configured_size() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind");
    let sink = Arc::new(Sink::default());
    let context = context_for(&listener, sink.clone());
    let server = serve_once(listener, "500 Internal Server Error", "down".to_owned());
    context.select_model("p/m", Some(200_000));
    server.join().expect("server");
    context.close();
    assert_eq!(sink.take()[0]["usage"], json!({"maxTokens":200_000}));
}

/// One call of the thread's own session, with `extra` merged into the event.
fn call(tool: &str, extra: Value) -> Value {
    let mut data = json!({"sessionID":"parent","assistantMessageID":"message","id":tool});
    for (key, value) in extra.as_object().expect("fields") {
        data[key] = value.clone();
    }
    data
}

#[test]
fn a_read_row_is_titled_by_its_path_and_keeps_plain_text() {
    let mut rig = Rig::new();
    let opened = rig.root(
        "session.tool.input.started",
        call("t", json!({"name":"read"})),
    );
    assert_eq!(opened[0]["itemType"], "tool_call");
    assert_eq!(
        opened[0]["payload"],
        json!({"name":"Read","title":"Read","kind":"read","status":"running"})
    );
    let updated = rig.root(
        "session.tool.input.ended",
        call("t", json!({"text":"{\"filePath\":\"src/a.rs\"}"})),
    );
    assert_eq!(updated[0]["type"], "item.updated");
    assert_eq!(updated[0]["payload"]["title"], "src/a.rs");
    assert_eq!(
        updated[0]["payload"]["locations"],
        json!([{"path":"src/a.rs"}])
    );
    let done = rig.root(
        "session.tool.success",
        call(
            "t",
            json!({"content":[{"type":"text","text":"one"},{"type":"text","text":"two"}]}),
        ),
    );
    assert_eq!(done[0]["type"], "item.completed");
    assert_eq!(done[0]["itemId"], opened[0]["itemId"]);
    assert_eq!(
        done[0]["payload"],
        json!({"name":"src/a.rs","title":"src/a.rs","kind":"read","status":"success",
            "locations":[{"path":"src/a.rs"}],"args":{"filePath":"src/a.rs"},
            "result":"one\ntwo"})
    );
}

#[test]
fn native_tools_get_their_own_row_types_and_fields() {
    let mut rig = Rig::new();
    for (tool, name, input, item_type, expected) in [
        (
            "a",
            "shell",
            json!({"command":"ls","cwd":"/repo"}),
            "command_execution",
            json!({"name":"shell","command":"ls","cwd":"/repo"}),
        ),
        (
            "b",
            "edit",
            json!({"filePath":"a.ts","oldString":"old\n","newString":"new\nmore\n"}),
            "file_change",
            json!({"name":"edit","path":"a.ts","diffSummary":{"added":2,"removed":1}}),
        ),
        (
            "c",
            "websearch",
            json!({"query":"rust"}),
            "web_search",
            json!({"name":"websearch","kind":"fetch","query":"rust"}),
        ),
        (
            "d",
            "grep",
            json!({"pattern":"fn main","path":"src"}),
            "tool_call",
            json!({"name":"fn main","kind":"search","locations":[{"path":"src"}]}),
        ),
        (
            "e",
            "todowrite",
            json!({}),
            "tool_call",
            json!({"name":"Update todo list"}),
        ),
        (
            "f",
            "skill",
            json!({"id":"review"}),
            "tool_call",
            json!({"name":"Skill","title":"Skill: review","args":{"skill":"review","id":"review"}}),
        ),
    ] {
        let opened = rig.root(
            "session.tool.input.started",
            call(tool, json!({"name":name})),
        );
        assert_eq!(opened[0]["itemType"], item_type, "{name}");
        let updated = rig.root("session.tool.called", call(tool, json!({"input":input})));
        for (key, value) in expected.as_object().expect("fields") {
            assert_eq!(&updated[0]["payload"][key], value, "{name} {key}");
        }
    }
}

#[test]
fn a_running_tool_shows_progress_and_a_script_names_its_calls() {
    let mut rig = Rig::new();
    rig.root(
        "session.tool.input.started",
        call("t", json!({"name":"execute"})),
    );
    let live = rig.root(
        "session.tool.progress",
        call(
            "t",
            json!({"metadata":{"title":"Indexing","tool":"grep","toolUses":2,"other":"x"}}),
        ),
    );
    assert_eq!(
        live[0]["payload"]["progress"],
        json!({"description":"Indexing","lastToolName":"grep","toolUses":2})
    );
    assert!(
        rig.root("session.tool.progress", call("t", json!({"metadata":{}})))
            .is_empty()
    );
    let done = rig.root(
        "session.tool.success",
        call(
            "t",
            json!({"metadata":{"toolCalls":[{"tool":"a"},{"tool":"a"},{"tool":"b"},
                {"name":"c"},{"tool":"d"}]}}),
        ),
    );
    assert_eq!(done[0]["payload"]["name"], "Execute: a, b, c +1");
}

#[test]
fn files_of_a_result_stay_blocks_and_inline_images_show() {
    let mut rig = Rig::new();
    let image = "data:image/png;base64,iVBORw0KGgo=";
    let content = json!([
        {"type":"text","text":"Recorded"},
        {"type":"file","uri":image,"mime":"image/png"},
        {"type":"file","uri":"file:///tmp/demo.mp4","mime":"video/mp4","name":"Demo"},
    ]);
    let mut run = |tool: &str, path: &str| {
        rig.root(
            "session.tool.input.started",
            call(tool, json!({"name":"read"})),
        );
        rig.root(
            "session.tool.called",
            call(tool, json!({"input":{"filePath":path}})),
        );
        rig.root(
            "session.tool.success",
            call(tool, json!({"content":content.clone()})),
        )[0]["payload"]
            .clone()
    };
    let shown = run("a", "/tmp/shot.png");
    assert_eq!(shown["images"], json!([image]));
    assert_eq!(
        shown["result"],
        json!([
            {"type":"text","text":"Recorded"},
            {"type":"file","uri":image,"mime":"image/png"},
            {"type":"resource_link","uri":"file:///tmp/demo.mp4","mimeType":"video/mp4",
                "name":"Demo"},
        ])
    );
    // The user's own attachment is not echoed back to them.
    let echoed = run("b", "/home/me/.poracode-nightly/attachments/d/1.png");
    assert!(echoed.get("images").is_none());
}

#[test]
fn a_failed_or_abandoned_tool_row_says_why() {
    let mut rig = Rig::new();
    rig.root(
        "session.tool.input.started",
        call("t", json!({"name":"shell"})),
    );
    let failed = rig.root(
        "session.tool.failed",
        call("t", json!({"error":{"type":"x","message":"not found"}})),
    );
    assert_eq!(failed[0]["payload"]["status"], "error");
    assert_eq!(failed[0]["payload"]["errorMessage"], "not found");
    assert_eq!(failed[0]["payload"]["result"], "not found");

    // What the tool printed before failing stays the result.
    rig.root(
        "session.tool.input.started",
        call("u", json!({"name":"shell"})),
    );
    let failed = rig.root(
        "session.tool.failed",
        call(
            "u",
            json!({"error":{"message":"exit 1"},"content":[{"type":"text","text":"log"}]}),
        ),
    );
    assert_eq!(failed[0]["payload"]["result"], "log");

    for end in ["turn", "step", "session"] {
        let opened = rig.root(
            "session.tool.input.started",
            call(end, json!({"name":"read"})),
        );
        let closed = match end {
            "turn" => {
                rig.transcript.end_turn(&rig.mapper, &rig.sink);
                rig.sink.take()
            }
            "step" => rig.root(
                "session.step.failed",
                json!({"assistantMessageID":"message","error":{"type":"aborted"}}),
            ),
            _ => {
                rig.transcript.close(&rig.mapper, &rig.sink);
                rig.sink.take()
            }
        };
        let done = row(&closed, "item.completed", &item_id(&opened[0]));
        assert_eq!(done["payload"]["status"], "error", "{end}");
        assert_eq!(
            done["payload"]["errorMessage"],
            "Tool execution ended without a result."
        );
        // A late result of a settled call draws no second row.
        assert!(
            rig.root("session.tool.success", call(end, json!({})))
                .is_empty()
        );
    }
}

#[test]
fn a_child_tool_row_is_mapped_like_the_thread_s_own() {
    let mut rig = Rig::new();
    rig.launch("tool", "child");
    rig.link("tool", "child");
    let mut data = child_read("child");
    let opened = rig.child("child", "session.tool.input.started", data.clone());
    data["input"] = json!({"filePath":"a.rs"});
    rig.child("child", "session.tool.called", data.clone());
    data["content"] = json!([{"type":"text","text":"body"}]);
    let done = rig.child("child", "session.tool.success", data);
    let done = row(&done, "item.completed", &item_id(&opened[0]));
    assert_eq!(done["payload"]["title"], "a.rs");
    assert_eq!(done["payload"]["kind"], "read");
    assert_eq!(done["payload"]["result"], "body");
}

fn part(ordinal: u64, field: &str, text: &str) -> Value {
    json!({"sessionID":"parent","assistantMessageID":"message","ordinal":ordinal,field:text})
}

#[test]
fn a_final_text_adds_only_what_the_pieces_missed() {
    let mut rig = Rig::new();
    let opened = rig.root("session.text.delta", part(0, "delta", "Hel"));
    let row = item_id(&opened[0]);
    let tail = rig.root("session.text.ended", part(0, "text", "Hello "));
    assert_eq!(
        tail,
        [
            json!({"type":"content.delta","threadId":"thread","itemId":row,
            "stream":"assistant_text","delta":"lo "})
        ]
    );
    // The same text again, and a part that agrees, add nothing.
    assert!(
        rig.root("session.text.ended", part(0, "text", "Hello "))
            .is_empty()
    );
    rig.root("session.text.delta", part(1, "delta", "wrold"));
    let fixed = rig.root("session.text.ended", part(1, "text", "world"));
    assert_eq!(
        fixed,
        [
            json!({"type":"content.delta","threadId":"thread","itemId":row,
            "stream":"assistant_text","delta":"Hello world","replace":true})
        ]
    );
}

#[test]
fn a_final_text_without_pieces_is_shown_and_reasoning_ends_with_it() {
    let mut rig = Rig::new();
    let shown = rig.root("session.reasoning.ended", part(0, "text", "Because."));
    let row = item_id(&shown[0]);
    assert_eq!(shown[1]["delta"], "Because.");
    assert_eq!(shown[2]["type"], "item.completed");
    assert_eq!(shown[2]["itemId"], row.as_str());
    assert!(
        rig.root("session.text.ended", part(0, "text", ""))
            .is_empty()
    );
    let reply = rig.root("session.text.ended", part(0, "text", "Done."));
    assert_eq!(reply[0]["itemType"], "assistant_message");
    assert_eq!(reply[1]["delta"], "Done.");
}
