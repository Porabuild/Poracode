//! An agent's bookkeeping calls are shown as what they mean.

use std::path::Path;

use super::super::*;
use crate::native_supervisor::ExecdClientConfig;

#[derive(Default)]
struct Sink(Mutex<Vec<Value>>);

impl ProviderEventSink for Sink {
    fn on_runtime_event(&self, event: Value) {
        lock_unpoisoned(&self.0).push(event);
    }
}

fn mapped(mapper: &mut CanonicalTurnMapper, updates: &[Value]) -> Vec<Value> {
    let updates: Vec<_> = updates
        .iter()
        .map(|payload| {
            let tool_call_id = payload["toolCallId"].as_str().unwrap_or("").to_owned();
            SessionUpdate {
                session_id: "session".to_owned(),
                kind: match payload["sessionUpdate"].as_str() {
                    Some("tool_call") => SessionUpdateKind::ToolCall { tool_call_id },
                    Some("tool_call_update") => SessionUpdateKind::ToolCallUpdate { tool_call_id },
                    other => SessionUpdateKind::Other(other.unwrap_or("").to_owned()),
                },
                payload: payload.clone(),
            }
        })
        .collect();
    mapped_updates(mapper, &updates)
}

fn mapped_updates(mapper: &mut CanonicalTurnMapper, updates: &[SessionUpdate]) -> Vec<Value> {
    let dir = tempfile::tempdir().expect("temporary directory");
    let execd = ExecdClient::new(ExecdClientConfig::direct_only(dir.path())).expect("execd");
    let project: &Path = dir.path();
    let terminals = AcpTerminalRegistry::new(
        Arc::new(execd),
        project.to_string_lossy().into_owned(),
        None,
    );
    let sink = Sink::default();
    for update in updates {
        map_acp_session_update(update, mapper, &sink, &terminals);
    }
    lock_unpoisoned(&sink.0).clone()
}

#[test]
fn a_todo_list_becomes_the_plan() {
    let mut mapper = CanonicalTurnMapper::new("thread");
    let todos = |status: &str| json!({"todos":[{"content":"Build", "status":status}]});
    let events = mapped(
        &mut mapper,
        &[
            json!({"sessionUpdate":"tool_call", "toolCallId":"a", "title":"todo_write",
                "rawInput":todos("in_progress")}),
            json!({"sessionUpdate":"tool_call_update", "toolCallId":"a",
                "rawInput":todos("in_progress")}),
            json!({"sessionUpdate":"tool_call_update", "toolCallId":"a",
                "status":"completed", "rawInput":todos("completed")}),
        ],
    );
    let kinds: Vec<_> = events
        .iter()
        .map(|event| {
            (
                event["type"].as_str(),
                event["payload"]["steps"][0]["status"].as_str(),
            )
        })
        .collect();
    assert_eq!(
        kinds,
        [
            (Some("item.started"), Some("in_progress")),
            (Some("item.updated"), Some("completed")),
            (Some("item.completed"), None),
        ]
    );
    assert!(events.iter().all(|event| event["itemType"] != "tool_call"));
}

#[test]
fn topic_changes_are_dropped_and_a_completion_note_is_a_reply() {
    let mut mapper = CanonicalTurnMapper::new("thread");
    let events = mapped(
        &mut mapper,
        &[
            json!({"sessionUpdate":"tool_call", "toolCallId":"a",
                "title":"Update topic to: tests"}),
            json!({"sessionUpdate":"tool_call_update", "toolCallId":"a", "status":"completed"}),
            json!({"sessionUpdate":"tool_call", "toolCallId":"b", "title":"task_complete",
                "rawInput":{"summary":"All done."}}),
            json!({"sessionUpdate":"tool_call_update", "toolCallId":"b", "status":"completed"}),
        ],
    );
    let types: Vec<_> = events.iter().map(|event| event["type"].as_str()).collect();
    assert_eq!(
        types,
        [
            Some("item.started"),
            Some("content.delta"),
            Some("item.completed")
        ]
    );
    assert_eq!(events[0]["itemType"], "assistant_message");
    assert_eq!(events[1]["delta"], "All done.");
}

#[test]
fn a_goal_keeps_one_card_until_it_ends() {
    let mut mapper = CanonicalTurnMapper::new("thread");
    let goal = |goal: Value| json!({"sessionUpdate":"goal", "_meta":{"poracodeGoal":goal}});
    let events = mapped(
        &mut mapper,
        &[
            goal(json!({"action":"set", "objective":"Ship it", "status":"active"})),
            goal(json!({"action":"updated", "status":"complete"})),
            goal(json!({"action":"updated", "objective":"Next", "status":"paused"})),
        ],
    );
    let cards: Vec<_> = events
        .iter()
        .filter(|event| event["type"] != "item.completed")
        .collect();
    assert_eq!(cards[0]["type"], "item.started");
    assert_eq!(cards[0]["payload"]["timeUsedSeconds"], 0);
    assert_eq!(cards[1]["type"], "item.updated");
    assert_eq!(cards[1]["itemId"], cards[0]["itemId"]);
    assert_eq!(cards[1]["payload"]["objective"], "Ship it");
    assert_eq!(cards[2]["type"], "item.started");
}

#[test]
fn text_that_carries_a_goal_change_is_still_shown() {
    let mut mapper = CanonicalTurnMapper::new("thread");
    let update = SessionUpdate {
        session_id: "session".to_owned(),
        kind: SessionUpdateKind::AgentMessageChunk(ContentBlock::Text {
            text: "Paused.".to_owned(),
        }),
        payload: json!({"_meta":{"poracodeGoal":{"action":"updated", "status":"paused"}}}),
    };
    let events = mapped_updates(&mut mapper, &[update]);
    assert!(events.iter().any(|event| event["delta"] == "Paused."));
    assert!(events.iter().any(|event| event["itemType"] == "goal"));
}

#[test]
fn a_call_that_launches_a_sub_agent_is_marked_as_one() {
    let mut mapper = CanonicalTurnMapper::new("thread");
    let events = mapped(
        &mut mapper,
        &[
            json!({"sessionUpdate":"tool_call", "toolCallId":"a", "title":"Scout",
                "rawInput":{"subagent_type":"scout", "prompt":"Look"}}),
            json!({"sessionUpdate":"tool_call", "toolCallId":"b", "title":"Read",
                "rawInput":{"prompt":"Look"}}),
        ],
    );
    let marked: Vec<_> = events
        .iter()
        .filter(|event| event["type"] == "item.started")
        .map(|event| event["payload"]["isSubAgent"] == true)
        .collect();
    assert_eq!(marked, [true, false]);
}

#[test]
fn a_sub_agent_session_is_nested_under_the_call_that_spawned_it() {
    let mut mapper = CanonicalTurnMapper::new("thread");
    let mut shape = grok_acp_shape::Shape::default();
    let mut update = |session: &str, payload: Value| {
        let tool_call_id = payload["toolCallId"].as_str().unwrap_or("").to_owned();
        let mut update = SessionUpdate {
            session_id: session.to_owned(),
            kind: match payload["sessionUpdate"].as_str() {
                Some("tool_call") => SessionUpdateKind::ToolCall { tool_call_id },
                Some("tool_call_update") => SessionUpdateKind::ToolCallUpdate { tool_call_id },
                Some("agent_message_chunk") => {
                    SessionUpdateKind::AgentMessageChunk(ContentBlock::Text {
                        text: payload["content"]["text"].as_str().unwrap_or("").to_owned(),
                    })
                }
                other => SessionUpdateKind::Other(other.unwrap_or("").to_owned()),
            },
            payload,
        };
        shape.update(&mut update).then_some(update)
    };
    let text = |text: &str| json!({"sessionUpdate":"agent_message_chunk", "content":{"type":"text", "text":text}});
    let updates: Vec<_> = [
        update(
            "main",
            json!({"sessionUpdate":"tool_call", "toolCallId":"a", "title":"spawn_subagent",
                "rawInput":{"description":"Look around"}}),
        ),
        update(
            "main",
            json!({"sessionUpdate":"subagent_spawned", "child_session_id":"child",
                "description":"Look around"}),
        ),
        update("child", text("from the child")),
        update("stranger", text("not ours")),
        update(
            "main",
            json!({"sessionUpdate":"tool_call_update", "toolCallId":"a", "status":"completed"}),
        ),
        update(
            "main",
            json!({"sessionUpdate":"goal_updated", "goal_id":"g", "objective":"Ship",
                "status":"user_paused"}),
        ),
    ]
    .into_iter()
    .flatten()
    .collect();

    let events = mapped_updates(&mut mapper, &updates);
    let row = events[0]["itemId"].clone();
    assert_eq!(events[0]["payload"]["isSubAgent"], true);
    let child = events
        .iter()
        .find(|event| event["delta"] == "from the child")
        .expect("child text");
    assert_eq!(child["parentItemId"], row);
    assert!(events.iter().all(|event| event["delta"] != "not ours"));
    let ended = |id: &Value| {
        events
            .iter()
            .position(|event| event["type"] == "item.completed" && event["itemId"] == *id)
    };
    assert!(ended(&child["itemId"]) < ended(&row), "{events:?}");
    let goal = events
        .iter()
        .find(|event| event["itemType"] == "goal")
        .expect("goal");
    assert_eq!(goal["payload"]["status"], "paused");
    assert_eq!(
        goal["payload"]["availableActions"],
        json!(["resume", "clear"])
    );
}

#[test]
fn tagged_reasoning_in_reply_text_is_shown_as_reasoning() {
    let chunk = |text: &str| SessionUpdate {
        session_id: "session".to_owned(),
        kind: SessionUpdateKind::AgentMessageChunk(ContentBlock::Text {
            text: text.to_owned(),
        }),
        payload: json!({}),
    };
    let mut mapper = CanonicalTurnMapper::new("thread");
    let events = mapped_updates(
        &mut mapper,
        &[
            chunk("\n"),
            chunk("<think>weigh"),
            chunk(" it</think>Done."),
            chunk(" Not a <think> tag."),
        ],
    );
    let deltas: Vec<_> = events
        .iter()
        .filter_map(|event| Some((event["stream"].as_str()?, event["delta"].as_str()?)))
        .collect();
    assert_eq!(
        deltas,
        [
            ("reasoning_text", "weigh"),
            ("reasoning_text", " it"),
            ("assistant_text", "Done."),
            ("assistant_text", " Not a <think> tag."),
        ]
    );
}
