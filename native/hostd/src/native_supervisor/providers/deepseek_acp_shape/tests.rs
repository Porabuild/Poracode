#![allow(clippy::unwrap_used)]

use super::*;

#[derive(Default)]
struct Sink(Mutex<Vec<Value>>);
impl ProviderEventSink for Sink {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.0).push(event);
    }
}

fn shaped(update: Value) -> Value {
    let config = ProviderSessionConfig::new("deepseek", "thread", ".");
    let mut shape = acp_profiles::update_shape("deepseek", &config).unwrap();
    let mut update = SessionUpdate {
        session_id: "native".to_owned(),
        kind: SessionUpdateKind::ToolCall {
            tool_call_id: "call".to_owned(),
        },
        payload: update,
    };
    assert!(shape(&mut update));
    update.payload
}

fn call(title: &str, input: Value) -> Value {
    json!({"sessionUpdate":"tool_call","toolCallId":"call","title":title,"kind":"other",
        "status":"in_progress","rawInput":input})
}

#[test]
fn bare_tool_names_get_the_kind_title_and_file_the_mapping_reads() {
    let bash = shaped(call("bash", json!({"command":"ls","workdir":"src"})));
    assert_eq!(bash["kind"], "execute");
    assert_eq!(bash["name"], "bash");
    assert_eq!(bash["rawInput"]["cwd"], "src");
    let read = shaped(call("read", json!({"file_path":"a.rs","offset":4})));
    assert_eq!(read["kind"], "read");
    assert_eq!(read["title"], "Read a.rs");
    assert_eq!(read["locations"], json!([{"path":"a.rs","line":4}]));
    let patch = shaped(call(
        "apply_patch",
        json!({"input":"*** Begin Patch\n*** Add File: a\n*** End Patch"}),
    ));
    assert_eq!(patch["title"], "Create patch");
    let search = shaped(call("web_search", json!({"queries":["one","two"]})));
    assert_eq!(search["rawInput"]["query"], "one, two");
    assert_eq!(search["title"], "Web search: one, two");
    // The model's words stay out of a title they would reclassify.
    let code = shaped(call("run_code", json!({"description":"Analyze files"})));
    assert_eq!(code["title"], "Code execution: Analyze files");
    let code = shaped(call("run_code", json!({"description":"Delete old files"})));
    assert_eq!(code["title"], "Code execution");
    for untouched in [
        call("mcp__docs__read", json!({})),
        call("Read the file", json!({})),
        call("unknown_tool", json!({})),
        json!({"sessionUpdate":"tool_call","toolCallId":"call","title":"read","kind":"fetch"}),
    ] {
        assert_eq!(shaped(untouched.clone()), untouched);
    }
}

#[test]
fn goal_tool_results_drive_the_goal_card() {
    let mut reader = acp_profiles::update_reader("deepseek").unwrap();
    let mut mapper = CanonicalTurnMapper::new("thread");
    let sink = Sink::default();
    let mut report = |result: &Value, status: &str| {
        for (kind, payload) in [
            (
                SessionUpdateKind::ToolCall {
                    tool_call_id: "goal-call".to_owned(),
                },
                call("get_goal", json!({})),
            ),
            (
                SessionUpdateKind::ToolCallUpdate {
                    tool_call_id: "goal-call".to_owned(),
                },
                json!({"status":status,"content":[{"type":"content",
                    "content":{"type":"text","text":result.to_string()}}]}),
            ),
        ] {
            let update = SessionUpdate {
                session_id: "native".to_owned(),
                kind,
                payload,
            };
            assert!(!reader.read(&update, &mut mapper, &sink));
        }
        std::mem::take(&mut *lock_unpoisoned(&sink.0))
    };
    let goal = |revision: u64, phase: &str| {
        json!({"goal":{"id":"g","revision":revision,"objective":"Ship it","phase":phase,
            "roundsStarted":2,"maxGoalRounds":100,
            "blockedReason":{"code":"round-limit","message":"Out of rounds"}},
            "activation":"disarmed"})
    };

    assert!(report(&goal(1, "active"), "failed").is_empty());
    assert!(report(&json!({}), "completed").is_empty());
    let started = report(&goal(2, "active"), "completed");
    assert_eq!(started[0]["type"], "item.started");
    assert_eq!(started[0]["itemId"], "deepseek-goal-thread-g");
    assert_eq!(started[0]["payload"]["action"], "set");
    assert_eq!(started[0]["payload"]["status"], "paused");
    assert_eq!(started[1]["type"], "item.completed");
    assert!(report(&goal(2, "active"), "completed").is_empty());
    assert!(report(&goal(1, "complete"), "completed").is_empty());
    let updated = report(&goal(3, "blocked"), "completed");
    assert_eq!(updated[0]["type"], "item.updated");
    assert_eq!(updated[0]["payload"]["status"], "budget_limited");
    assert_eq!(updated[0]["payload"]["iterations"], 2);
    assert_eq!(updated[0]["payload"]["lastReason"], "Out of rounds");
    let cleared = report(&json!({"goal":null}), "completed");
    assert_eq!(cleared[0]["payload"]["action"], "cleared");
    assert!(report(&json!({"goal":null}), "completed").is_empty());
}
