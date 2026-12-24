//! ACP tool calls keep the command, file change, search and text structure the
//! transcript renders.

use super::super::*;
use crate::native_supervisor::ExecdClientConfig;

struct Sink(Mutex<Vec<Value>>);
impl ProviderEventSink for Sink {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.0).push(event);
    }
}

/// The events of one call: its opening notification, then its updates.
fn run(notifications: &[Value]) -> Vec<Value> {
    let sink = Sink(Mutex::new(Vec::new()));
    let state = tempfile::tempdir().expect("fixture");
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(state.path())).expect("fixture");
    let terminals = AcpTerminalRegistry::new(Arc::new(execd), ".", None);
    let mut mapper = CanonicalTurnMapper::new("thread");
    for (index, payload) in notifications.iter().enumerate() {
        let tool_call_id = "call".to_owned();
        let kind = if index == 0 {
            SessionUpdateKind::ToolCall { tool_call_id }
        } else {
            SessionUpdateKind::ToolCallUpdate { tool_call_id }
        };
        let update = SessionUpdate {
            session_id: "session".to_owned(),
            kind,
            payload: payload.clone(),
        };
        map_acp_session_update(&update, &mut mapper, &sink, &terminals);
    }
    lock_unpoisoned(&sink.0).clone()
}

fn text(text: &str) -> Value {
    json!({"type":"content", "content":{"type":"text", "text":text}})
}

#[test]
fn a_command_keeps_its_command_and_plain_text_output() {
    let events = run(&[
        json!({"title":"Run tests", "kind":"execute", "status":"pending",
            "rawInput":{"command":"cargo test", "cwd":"/work"}}),
        json!({"status":"completed", "content":[text("2 passed"), text("done")]}),
    ]);
    assert_eq!(events[0]["itemType"], "command_execution");
    assert_eq!(events[0]["payload"]["command"], "cargo test");
    assert_eq!(events[0]["payload"]["cwd"], "/work");
    assert_eq!(events[0]["payload"]["kind"], "execute");
    assert_eq!(events[1]["type"], "item.completed");
    assert_eq!(events[1]["payload"]["result"], "2 passed\ndone");
    assert_eq!(events[1]["payload"]["status"], "success");

    let titled = run(&[json!({"title":"git status", "kind":"execute", "status":"completed"})]);
    assert_eq!(titled[0]["payload"]["command"], "git status");
}

#[test]
fn a_diff_block_becomes_a_file_change() {
    let events = run(&[
        json!({"title":"Edit notes", "kind":"edit", "status":"in_progress",
            "locations":[{"path":"/work/src/notes.md", "line":3}]}),
        json!({"status":"completed", "content":[
            {"type":"diff", "path":"/work/src/notes.md",
             "oldText":"one\ntwo\nthree\n", "newText":"one\n2\nthree\n"},
        ]}),
    ]);
    assert_eq!(events[0]["itemType"], "file_change");
    assert_eq!(events[0]["payload"]["path"], "/work/src/notes.md");
    assert_eq!(events[0]["payload"]["locations"][0]["line"], 3);
    let done = &events[1]["payload"];
    assert_eq!(done["path"], "/work/src/notes.md");
    assert_eq!(done["changeKind"], "edit");
    assert_eq!(done["diffSummary"], json!({"added":1, "removed":1}));
    assert_eq!(done["editOldText"], "one\ntwo\nthree\n");
    assert_eq!(done["editNewText"], "one\n2\nthree\n");
    assert_eq!(
        done["result"],
        "diff --git a//work/src/notes.md b//work/src/notes.md\n\
         --- a//work/src/notes.md\n+++ b//work/src/notes.md\n\
         @@ -1,3 +1,3 @@\n one\n-two\n+2\n three"
    );
}

#[test]
fn a_new_file_counts_only_additions() {
    let events = run(&[
        json!({"title":"Write file", "kind":"edit", "status":"completed",
        "content":[{"type":"diff", "path":"a.txt", "newText":"x\ny\n"}]}),
    ]);
    let done = &events[1]["payload"];
    assert_eq!(done["changeKind"], "create");
    assert_eq!(done["diffSummary"], json!({"added":2, "removed":0}));
}

#[test]
fn searches_keep_their_query_and_hits() {
    let web = run(&[json!({"title":"Web search: rust", "kind":"other",
        "rawInput":{"query":"rust"}, "status":"completed"})]);
    assert_eq!(web[0]["itemType"], "web_search");
    assert_eq!(web[0]["payload"]["query"], "rust");

    let files = run(&[
        json!({"title":"Grep", "kind":"search", "status":"completed", "content":[
            {"type":"content", "content":{"type":"resource_link", "uri":"file:///work/a%20b.rs"}},
        ]}),
    ]);
    assert_eq!(files[0]["itemType"], "tool_call");
    assert_eq!(files[0]["payload"]["result"], "/work/a b.rs");
}

#[test]
fn an_unnamed_call_is_named_when_it_finishes() {
    let events = run(&[json!({"status":"pending"}), json!({"status":"completed"})]);
    assert_eq!(events[0]["payload"].get("name"), None);
    assert_eq!(events[1]["payload"]["name"], "Tool");
}

#[test]
fn a_finished_read_shows_the_image_file_it_names() {
    let dir = tempfile::tempdir().expect("fixture");
    let image = dir.path().join("shot.png");
    std::fs::write(&image, b"png").expect("fixture");
    let path = image.to_string_lossy().into_owned();
    let state = tempfile::tempdir().expect("fixture");
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(state.path())).expect("fixture");
    let cwd = dir.path().to_string_lossy().into_owned();
    let terminals = AcpTerminalRegistry::new(Arc::new(execd), cwd, None);
    let sink = Sink(Mutex::new(Vec::new()));
    let mut mapper = CanonicalTurnMapper::new("thread");
    // The finishing update repeats neither the kind nor the places.
    for (index, payload) in [
        json!({"title":"View shot.png", "kind":"read", "status":"pending",
            "locations":[{"path":path}]}),
        json!({"status":"completed"}),
    ]
    .into_iter()
    .enumerate()
    {
        let tool_call_id = "call".to_owned();
        let kind = if index == 0 {
            SessionUpdateKind::ToolCall { tool_call_id }
        } else {
            SessionUpdateKind::ToolCallUpdate { tool_call_id }
        };
        let update = SessionUpdate {
            session_id: "session".to_owned(),
            kind,
            payload,
        };
        map_acp_session_update(&update, &mut mapper, &sink, &terminals);
    }
    let events = lock_unpoisoned(&sink.0);
    assert!(
        events[0]["payload"].get("images").is_none(),
        "{}",
        events[0]
    );
    assert_eq!(
        events[1]["payload"]["images"],
        json!(["data:image/png;base64,cG5n"])
    );
}
