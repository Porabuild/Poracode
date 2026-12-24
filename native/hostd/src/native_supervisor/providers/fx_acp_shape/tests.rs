use std::sync::Mutex;

use poracode_supervisor::acp_client::SessionUpdateKind;

use super::*;
use crate::native_supervisor::providers::{ContentBlock, lock_unpoisoned};

fn call(id: &str, fields: Value) -> Value {
    let mut update = json!({"sessionUpdate":"tool_call_update", "toolCallId":id});
    if let (Some(update), Some(fields)) = (update.as_object_mut(), fields.as_object()) {
        update.extend(fields.clone());
    }
    update
}

fn subagent(id: &str) -> Value {
    call(id, json!({"sessionUpdate":"tool_call", "name":"subagent"}))
}

fn mcp(id: &str) -> Value {
    call(
        id,
        json!({"_meta":{"fx":{"toolCall":{"mcp":{"server":"s", "tool":"t"}}}}}),
    )
}

fn text(text: &str) -> Value {
    json!([{"type":"content", "content":{"type":"text", "text":text}}])
}

/// The content of one update after the calls in `seen`.
fn content_after(seen: Value, id: &str, status: &str, output: &str) -> Value {
    let mut shape = Shape::default();
    if !seen.is_null() {
        shape.update(&mut seen.clone());
    }
    let mut update = call(id, json!({"status":status, "content":text(output)}));
    shape.update(&mut update);
    update["content"].take()
}

#[test]
fn run_actions_launch_sub_agents_and_messages_do_not() {
    let mut shape = Shape::default();
    let launch = |shape: &mut Shape, title: &str, task: &str| {
        let mut update = call(
            "a",
            json!({"name":"subagent", "title":title,
                "rawInput":{"action":"run", "task":task}}),
        );
        shape.update(&mut update);
        update
    };
    let run = launch(&mut shape, "  Inspect the repo  ", "Inspect the layout");
    assert_eq!(run["title"], "Inspect the repo");
    assert_eq!(
        run["rawInput"],
        json!({"action":"run", "task":"Inspect the layout", "_toolName":"task",
            "prompt":"Inspect the layout", "description":"Inspect the repo"})
    );
    let prefixed = launch(&mut shape, "Subagent · Inspect README", "Inspect it");
    assert_eq!(prefixed["title"], "Inspect README");
    let long = "x".repeat(100);
    let untitled = launch(&mut shape, "", &format!("{long}\nsecond"));
    assert_eq!(untitled["rawInput"]["description"], "x".repeat(80));
    // Known from its first frame on.
    let mut later = call("a", json!({"rawInput":{"action":"run", "task":"Go"}}));
    shape.update(&mut later);
    assert_eq!(later["rawInput"]["_toolName"], "task");

    for untouched in [
        call(
            "b",
            json!({"name":"subagent", "title":"Message",
                "rawInput":{"action":"message", "message":"hi"}}),
        ),
        call("c", json!({"name":"read_file", "rawInput":{"path":"a.ts"}})),
    ] {
        let mut update = untouched.clone();
        shape.update(&mut update);
        assert_eq!(update, untouched);
    }
}

#[test]
fn envelopes_become_the_text_the_tool_produced() {
    let denied = r#"{"error":{"type":"denied","tool_name":"shell","message":"Denied"}}"#;
    let cancelled = r#"{"error":{"type":"failed","tool_name":"subagent",
        "message":"Tool execution failed","details":{"error":"Cancelled"}}}"#;
    let cases = [
        (
            subagent("a"),
            "completed",
            r#"{"ok":true,"result":"Three lines.","error_code":null}"#,
            "Three lines.",
        ),
        (
            subagent("a"),
            "completed",
            r#"{"ok":false,"result":null,"error_code":"timeout"}"#,
            "timeout",
        ),
        (
            subagent("a"),
            "failed",
            r#"{"ok":false,"error":{"message":"boom"},"error_code":"x"}"#,
            "boom",
        ),
        (Value::Null, "failed", denied, "Denied"),
        (
            subagent("a"),
            "failed",
            cancelled,
            "Tool execution failed: Cancelled",
        ),
    ];
    for (seen, status, output, expected) in cases {
        assert_eq!(
            content_after(seen, "a", status, output),
            text(expected),
            "{output}"
        );
    }
}

#[test]
fn output_that_is_not_an_fx_envelope_stays() {
    let wrapper = r#"{"server":"s","tool":"t","result":{"content":[{"type":"text","text":"x"}]}}"#;
    let cases = [
        (subagent("a"), "completed", "not json"),
        (
            Value::Null,
            "completed",
            r#"{"error":{"type":"denied","tool_name":"shell","message":"Denied"}}"#,
        ),
        // A failed command's own output.
        (
            Value::Null,
            "failed",
            r#"{"error":{"message":"Not Found"}}"#,
        ),
        (
            Value::Null,
            "failed",
            r#"{"error":{"type":"invalid_request_error","message":"Bad"}}"#,
        ),
        (
            mcp("a"),
            "completed",
            r#"{"server":"s","tool":"t","result":{"content":[{"type":"weird"}]}}"#,
        ),
        (Value::Null, "completed", wrapper),
    ];
    for (seen, status, output) in cases {
        assert_eq!(
            content_after(seen, "a", status, output),
            text(output),
            "{output}"
        );
    }
}

#[test]
fn mcp_results_expand_into_their_entries() {
    let output = json!({"server":"s", "tool":"t", "result":{"content":[
        {"type":"text", "text":"a"},
        {"type":"image", "data":"AAAA", "mimeType":"image/png"},
    ]}})
    .to_string();
    assert_eq!(
        content_after(mcp("a"), "a", "completed", &output),
        json!([
            {"type":"content", "content":{"type":"text", "text":"a"}},
            {"type":"content",
                "content":{"type":"image", "data":"AAAA", "mimeType":"image/png"}},
        ])
    );
}

#[test]
fn a_cut_mcp_wrapper_shows_the_readable_start_of_its_text() {
    let wrapper = |inner: &str| {
        let text = json!(inner).to_string();
        format!(
            r#"{{"server":"s","tool":"t","result":{{"content":[{{"type":"text","text":{text}}}],"isError":false}}}}"#
        )
    };
    let cut = |inner: &str, escaped: usize| {
        let whole = wrapper(inner);
        let start = whole.find(r#""text":""#).expect("text") + 8;
        whole[..start + escaped].to_owned()
    };
    let cases = [
        (cut("one\n\"two\" tail", 10), "one\n\"two…"),
        // Cut after a lone backslash, then inside a `\u` escape.
        (cut("before\u{1}after", 7), "before…"),
        (cut("before\u{1}after", 10), "before…"),
        // Cut after the text's closing quote.
        (cut("complete", 9), "complete"),
    ];
    for (output, expected) in cases {
        assert_eq!(
            content_after(mcp("a"), "a", "completed", &output),
            text(expected),
            "{output}"
        );
    }
    // Not the wrapper, or not an MCP call.
    let short = r#"{"server":"s","#;
    for (seen, output) in [(mcp("a"), short.to_owned()), (Value::Null, cut("abc", 2))] {
        assert_eq!(
            content_after(seen, "a", "completed", &output),
            text(&output)
        );
    }
}

#[derive(Default)]
struct Sink(Mutex<Vec<Value>>);

impl ProviderEventSink for Sink {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.0).push(event);
    }
}

/// Reads one chunk; what it shows is `notice`, `new` (closing the open reply)
/// or `same`.
fn read(messages: &mut Messages, id: Option<&str>, chunk: &str) -> &'static str {
    let mut mapper = CanonicalTurnMapper::new("thread");
    mapper.open_assistant_item_id = Some("open".to_owned());
    let mut payload = json!({"sessionUpdate":"agent_message_chunk",
        "content":{"type":"text", "text":chunk}});
    if let Some(id) = id {
        payload["messageId"] = json!(id);
    }
    let update = SessionUpdate {
        session_id: "s1".to_owned(),
        kind: SessionUpdateKind::AgentMessageChunk(ContentBlock::text(chunk)),
        payload,
    };
    let sink = Sink::default();
    let shown = messages.read(&update, &mut mapper, &sink);
    let events = lock_unpoisoned(&sink.0);
    if shown {
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["type"], "warning");
        assert_eq!(events[0]["message"], chunk.trim());
        assert!(mapper.open_assistant_item_id.is_some());
        "notice"
    } else if mapper.open_assistant_item_id.is_none() {
        "new"
    } else {
        "same"
    }
}

#[test]
fn a_new_message_id_starts_a_new_reply_and_notices_are_no_boundary() {
    let mut messages = Messages::default();
    let steps = [
        (Some("notice-first"), "[context] first", "notice"),
        (Some("a"), "first", "same"),
        (None, "[context] no id", "same"),
        (Some("a"), "[context] not a notice", "same"),
        (Some("n"), "[context] budget   ", "notice"),
        (Some("n"), "and more", "notice"),
        (Some("a"), "continued", "same"),
        (Some("b"), "second", "new"),
    ];
    for (id, chunk, expected) in steps {
        assert_eq!(read(&mut messages, id, chunk), expected, "{chunk}");
    }
}
