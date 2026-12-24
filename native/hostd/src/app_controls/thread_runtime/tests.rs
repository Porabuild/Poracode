//! Ported from the deleted `threadRuntime` and `threadContext` tool tests.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::super::tests::{Calls, caller, fake_mcp, methods, seed_thread};
use super::*;

fn server() -> (tempfile::TempDir, AppControlsMcpServer, Calls) {
    let (dir, mcp, calls) = fake_mcp(|method, _| {
        Ok(match method {
            "appThreadRequests" => json!({"action": "list", "requests": [{"requestId": "r"}]}),
            _ => Value::Null,
        })
    });
    seed_thread(&mcp, "t", json!({}));
    seed_thread(&mcp, "me", json!({}));
    (dir, mcp, calls)
}

fn last(calls: &Calls) -> (String, Value) {
    calls.lock().unwrap().last().cloned().unwrap()
}

#[test]
fn steering_and_follow_ups_reuse_the_saved_config() {
    let (_dir, mcp, calls) = server();
    let call = |name: &str, args: Value| mcp.dispatch_tool(name, &args, &caller("me"));
    call(
        "steer_thread",
        json!({"threadId": "t", "prompt": " turn left "}),
    )
    .unwrap();
    assert_eq!(
        last(&calls),
        (
            "setPendingSteer".to_owned(),
            json!({"threadId": "t", "prompt": "turn left", "config": {"model": "m"}})
        )
    );
    call("steer_thread", json!({"threadId": "t", "clear": true})).unwrap();
    assert_eq!(last(&calls).0, "clearPendingSteer");
    call(
        "thread_follow_ups",
        json!({"action": "enqueue", "threadId": "t", "prompt": "next"}),
    )
    .unwrap();
    assert_eq!(
        last(&calls),
        (
            "queueThreadFollowUp".to_owned(),
            json!({"threadId": "t", "prompt": "next", "config": {"model": "m"}})
        )
    );
    call(
        "thread_follow_ups",
        json!({"action": "reorder", "threadId": "t", "id": "a", "beforeId": null}),
    )
    .unwrap();
    assert_eq!(
        last(&calls).1,
        json!({"threadId": "t", "id": "a", "beforeId": null})
    );
    for bad in [
        json!({"action": "enqueue", "threadId": "t", "prompt": " "}),
        json!({"action": "remove", "threadId": "t"}),
        json!({"action": "drop", "threadId": "t"}),
    ] {
        assert!(call("thread_follow_ups", bad.clone()).is_err(), "{bad}");
    }
}

#[test]
fn a_thread_cannot_rewrite_its_own_turn() {
    let (_dir, mcp, calls) = server();
    for (name, args) in [
        ("steer_thread", json!({"threadId": "me", "prompt": "x"})),
        ("rollback_thread", json!({"threadId": "me", "numTurns": 1})),
        ("thread_goal", json!({"action": "pause", "threadId": "me"})),
        (
            "thread_follow_ups",
            json!({"action": "steer", "threadId": "me", "id": "a"}),
        ),
        (
            "restore_thread_checkpoint",
            json!({"threadId": "me", "checkpointItemId": "i", "operationKey": "12345678"}),
        ),
        (
            "thread_session_actions",
            json!({"action": "invoke", "threadId": "me", "actionId": "a", "payload": {}}),
        ),
    ] {
        let error = mcp
            .dispatch_tool(name, &args, &caller("me"))
            .expect_err(name);
        assert!(error.contains("your own thread"), "{name}: {error}");
    }
    assert!(methods(&calls).is_empty());
    let too_many = json!({"threadId": "t", "numTurns": 21});
    assert!(
        mcp.dispatch_tool("rollback_thread", &too_many, &caller("me"))
            .is_err()
    );
}

#[test]
fn goals_context_and_live_requests_are_read() {
    let (_dir, mcp, _) = server();
    let call = |name: &str, args: Value| mcp.dispatch_tool(name, &args, &caller("me"));
    let goal = call("thread_goal", json!({"action": "get", "threadId": "t"})).unwrap();
    assert!(goal["goal"].is_null());
    mcp.db
        .apply_thread_runtime_events(
            "t",
            &[
                json!({"type": "item.started", "threadId": "t", "itemId": "g",
                     "itemType": "goal", "payload": {"objective": "ship"}}),
            ],
            &mcp.events,
        )
        .expect("seed goal");
    let goal = call("thread_goal", json!({"action": "get", "threadId": "t"})).unwrap();
    assert_eq!(goal["goal"], json!({"itemId": "g", "objective": "ship"}));
    let requests = call(
        "thread_context",
        json!({"action": "live_requests", "threadId": "t"}),
    )
    .unwrap();
    assert_eq!(requests["requests"][0]["requestId"], "r");
    assert_eq!(requests["requests"][0]["responseMode"], "options");
    let usage = call(
        "thread_context",
        json!({"action": "usage", "threadId": "t"}),
    )
    .unwrap();
    assert!(usage["contextUsage"].is_null());
    let error = call(
        "thread_context",
        json!({"action": "extract", "threadId": "t"}),
    );
    assert!(error.unwrap_err().contains("no saved provider session"));
}

#[test]
fn stored_prompts_and_the_transcript_are_read_without_private_input() {
    let (_dir, mcp, _) = fake_mcp(|method, _| {
        Ok(match method {
            "getThreadSnapshots" => {
                json!([{"threadId": "t", "status": "working", "attention": "needs_approval"}])
            }
            _ => Value::Null,
        })
    });
    seed_thread(&mcp, "t", json!({}));
    seed_thread(&mcp, "idle", json!({}));
    let opened = |thread: &str| {
        let events = [
            json!({"type": "item.started", "threadId": thread, "itemId": "u",
                "itemType": "user_message", "payload": {"content": [{"kind": "text", "text": "fix the build"}]}}),
            json!({"type": "request.opened", "threadId": thread, "requestId": "r",
                "requestType": "command_execution_approval",
                "payload": {"summary": "Run a command", "details": {
                    "toolName": "Bash", "description": "Runs the tests",
                    "input": {"command": "private-input"}}}}),
        ];
        mcp.db
            .apply_thread_runtime_events(thread, &events, &mcp.events)
            .expect("seed prompt");
    };
    opened("t");
    opened("idle");
    let call = |args: Value| {
        mcp.dispatch_tool("thread_context", &args, &caller("me"))
            .unwrap()
    };

    let listed = call(json!({"action": "requests", "threadId": "t"}));
    assert_eq!(listed["status"], "needs_approval");
    assert_eq!(listed["requests"][0]["requestId"], "r");
    assert_eq!(listed["requests"][0]["responseMode"], "options");
    assert!(listed["requests"][0].get("details").is_none());
    let detailed = call(
        json!({"action": "requests", "threadId": "t", "requestId": "r", "includeDetails": true}),
    );
    assert_eq!(
        detailed["requests"][0]["details"]["description"],
        "Runs the tests"
    );
    assert!(!detailed.to_string().contains("private-input"));
    let other = call(json!({"action": "requests", "threadId": "t", "requestId": "no"}));
    assert_eq!(other["requests"], json!([]));
    // A thread that is not waiting reports nothing to answer.
    let idle = call(json!({"action": "requests", "threadId": "idle"}));
    assert_eq!(idle["requests"], json!([]));

    let transcript = call(json!({"action": "transcript", "threadId": "t"}));
    assert_eq!(transcript["context"]["contentKind"], "transcript");
    let summary = transcript["context"]["summary"].as_str().unwrap();
    assert!(summary.contains("fix the build"), "{summary}");
    assert!(!summary.contains("private-input"), "{summary}");
}

#[test]
fn history_is_paged_by_action() {
    let (_dir, mcp, _) = server();
    let events: Vec<Value> = (0..3)
        .map(|n| {
            json!({"type": "item.started", "threadId": "t", "itemId": format!("i{n}"),
                   "itemType": "user_message", "payload": {}})
        })
        .collect();
    mcp.db
        .apply_thread_runtime_events("t", &events, &mcp.events)
        .expect("seed history");
    let call = |args: Value| mcp.dispatch_tool("read_thread_history", &args, &caller("me"));
    let page = call(json!({"threadId": "t", "action": "items", "limit": 2})).unwrap();
    assert_eq!(page["items"].as_array().map(Vec::len), Some(2), "{page}");
    assert!(!page["nextCursor"].is_null());
    let item = call(json!({"threadId": "t", "action": "detail", "itemId": "i0"})).unwrap();
    assert_eq!(item["item"]["id"], "i0");
    call(json!({"threadId": "t", "action": "turns"})).unwrap();
    let error = call(json!({"threadId": "t", "action": "detail", "itemId": "i0", "maxBytes": 1}));
    assert!(error.is_err());
    assert!(call(json!({"threadId": "t", "action": "detail", "itemId": "no"})).is_err());
}
