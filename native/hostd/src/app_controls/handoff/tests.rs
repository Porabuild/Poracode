#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::sync::Arc;

use serde_json::{Value, json};

use super::super::tests::{Calls, caller, fake_mcp, seed_thread, test_mcp_with_supervisor};
use super::*;

/// Chat and terminal statuses of a source and a target provider.
fn statuses() -> Value {
    let status = |kind: &str| {
        json!({
            "kind": kind, "label": kind.to_uppercase(), "installed": true,
            "capabilities": {
                "presentationMode": "gui", "presentationModes": ["gui", "terminal"],
                "efforts": ["low", "high"], "defaultEffort": "high",
            },
        })
    };
    json!({ "windows": [status("sample"), status("other")], "wsl": [] })
}

/// A supervisor that knows both providers; `reads` says whether the source
/// session had `read_thread`.
fn reply(method: &str, reads: bool) -> Result<Value, String> {
    Ok(match method {
        "getAgentStatuses" => statuses(),
        "getThreadSnapshots" => json!([{
            "threadId": "source", "agentKind": "sample",
            "threadMentionToolsAvailable": reads,
        }]),
        "extractContext" => json!({
            "summary": "what was done", "sourceProvider": "sample", "contentKind": "summary",
        }),
        "closeThreadConfirmed" => json!({ "confirmed": true }),
        "startThread" => json!({}),
        other => return Err(format!("unexpected {other}")),
    })
}

fn handoff(server: &AppControlsMcpServer, extra: Value) -> Result<Value, String> {
    let mut args = json!({
        "sourceThreadId": "source", "intent": "switch", "agentKind": "other",
        "presentationMode": "gui", "config": { "model": "next" },
        "operationKey": "operation-1",
    });
    if let (Some(args), Value::Object(extra)) = (args.as_object_mut(), extra) {
        args.extend(extra);
    }
    server.dispatch_tool("handoff_thread", &args, &caller("caller"))
}

fn source(server: &AppControlsMcpServer, extra: Value) {
    let mut thread = json!({ "title": "Fix it", "status": "idle" });
    if let (Some(thread), Value::Object(extra)) = (thread.as_object_mut(), extra) {
        thread.extend(extra);
    }
    seed_thread(server, "source", thread);
}

fn row(server: &AppControlsMcpServer, id: &str) -> Value {
    server.require_thread(id).expect("row")
}

fn sent(calls: &Calls, method: &str) -> Vec<Value> {
    calls
        .lock()
        .expect("calls")
        .iter()
        .filter(|(name, _)| name == method)
        .map(|(_, payload)| payload.clone())
        .collect()
}

#[test]
fn a_chat_switches_provider_in_place_and_reads_its_own_history() {
    let (_dir, server, calls) = fake_mcp(|method, _| reply(method, true));
    source(
        &server,
        json!({ "config": { "model": "m", "runtimeVariant": "v", "crew": null,
                            "pluginOverrides": { "kept": true } } }),
    );
    let result = handoff(&server, json!({})).expect("switch");
    assert_eq!(
        result,
        json!({ "threadId": "source", "sourceThreadId": "source", "mode": "in_place",
                "context": "thread-transcript", "sourceDisposition": "continued" })
    );
    let start = sent(&calls, "startThread").remove(0);
    assert_eq!(start["providerSwitch"]["fromAgentKind"], "sample");
    assert_eq!(
        start["providerSwitch"]["contextStrategy"],
        "thread-transcript"
    );
    assert_eq!(
        start["prompt"],
        "Continue where the previous provider left off."
    );
    assert_eq!(start["automaticPrompt"], true);
    assert!(start.get("segments").is_none());
    assert_eq!(start["config"]["pluginOverrides"], json!({ "kept": true }));
    assert!(start["config"].get("runtimeVariant").is_none(), "{start}");
    assert_eq!(row(&server, "source")["agentKind"], "other");
    // A lost response is answered without switching again.
    assert_eq!(handoff(&server, json!({})).expect("replay"), result);
    assert_eq!(sent(&calls, "startThread").len(), 1);
}

#[test]
fn a_fork_mentions_the_source_and_joins_its_group() {
    let (_dir, server, calls) = fake_mcp(|method, _| reply(method, true));
    source(&server, json!({}));
    let result = handoff(
        &server,
        json!({ "intent": "fork", "prompt": "try another way" }),
    )
    .expect("fork");
    assert_eq!(result["mode"], "fork");
    assert_eq!(result["context"], "thread-transcript");
    assert_eq!(result["sourceDisposition"], "open");
    let id = result["threadId"].as_str().expect("id");
    let forked = row(&server, id);
    assert_eq!(forked["title"], "Fix it (fork)");
    assert_eq!(forked["agentKind"], "other");
    let original = row(&server, "source");
    assert_eq!(original["groupName"], "Fix it");
    assert_eq!(original["groupId"], forked["groupId"]);
    assert_eq!(original["done"], false);
    let start = sent(&calls, "startThread").remove(0);
    assert_eq!(start["mentionHandoff"], true);
    assert_eq!(start["segments"][0]["kind"], "thread");
    assert_eq!(start["segments"][0]["threadId"], "source");
    assert_eq!(start["prompt"], "@Fix it try another way");
    assert!(sent(&calls, "closeThreadConfirmed").is_empty());
}

#[test]
fn a_terminal_session_is_summarized_and_the_source_is_retired() {
    let (_dir, server, calls) = fake_mcp(|method, _| reply(method, true));
    source(
        &server,
        json!({ "presentationMode": "terminal", "config": { "model": "m" },
                "sessionRef": { "providerSessionId": "s1", "discoveredAt": "2026-01-01T00:00:00.000Z" } }),
    );
    let result = handoff(&server, json!({ "presentationMode": "terminal" })).expect("replace");
    assert_eq!(result["mode"], "replacement");
    assert_eq!(result["context"], "context-file");
    assert_eq!(result["sourceDisposition"], "done");
    let extraction = sent(&calls, "extractContext").remove(0);
    assert_eq!(
        extraction["selection"],
        json!({ "model": "m", "effort": "high" })
    );
    // Without attachment storage the context still reaches the provider.
    let start = sent(&calls, "startThread").remove(0);
    let prompt = start["prompt"].as_str().expect("prompt");
    assert!(
        prompt.starts_with("[Context from previous sample session]\n\nwhat was done\n\n"),
        "{prompt}"
    );
    assert_eq!(row(&server, "source")["done"], true);
}

#[test]
fn a_chat_without_read_access_is_attached_as_a_file() {
    let (dir, server, native) = test_mcp_with_supervisor();
    let mut server = server;
    let calls = Calls::default();
    let seen = Arc::clone(&calls);
    server.fake_supervisor = Some(Arc::new(move |method, payload| {
        seen.lock()
            .expect("calls")
            .push((method.to_owned(), payload));
        reply(method, false)
    }));
    super::super::tests::seed_project(&server, "p", json!({ "kind": "posix", "path": "/repo" }));
    source(&server, json!({}));
    let item = |id: &str, kind: &str, text: &str| {
        json!({"type": "item.started", "threadId": "source", "itemId": id, "itemType": kind,
               "payload": {"content": [{"kind": "text", "text": text}]}})
    };
    server
        .db
        .apply_thread_runtime_events(
            "source",
            &[
                item("u", "user_message", "the question"),
                item("a", "assistant_message", "the answer"),
            ],
            &server.events,
        )
        .expect("seed transcript");

    let result = handoff(&server, json!({})).expect("switch");
    assert_eq!(result["context"], "context-file");
    let start = sent(&calls, "startThread").remove(0);
    assert_eq!(start["providerSwitch"]["contextStrategy"], "context-file");
    assert_eq!(start["segments"][1]["kind"], "attachment");
    let path = std::path::PathBuf::from(start["segments"][1]["path"].as_str().expect("path"));
    let attachments = dir.path().join("attachments").canonicalize();
    assert!(
        path.canonicalize()
            .expect("context file")
            .starts_with(attachments.expect("attachments")),
        "{path:?}"
    );
    let file = std::fs::read_to_string(&path).expect("context file");
    assert!(
        file.starts_with("Chat history of this conversation from the SAMPLE session"),
        "{file}"
    );
    assert!(
        file.contains("the question") && file.contains("the answer"),
        "{file}"
    );
    assert!(sent(&calls, "extractContext").is_empty());
    native.terminal().clean_shutdown();
}

#[test]
fn refusals_start_nothing() {
    let (_dir, server, calls) = fake_mcp(|method, _| reply(method, true));
    source(&server, json!({}));
    for (extra, expected) in [
        (
            json!({ "agentKind": "sample", "operationKey": "operation-same" }),
            "Choose a different provider.",
        ),
        (
            json!({ "agentKind": "absent", "operationKey": "operation-absent" }),
            "The selected provider is unavailable in that presentation on this host.",
        ),
    ] {
        assert_eq!(handoff(&server, extra).expect_err("refused"), expected);
    }
    let own = server
        .dispatch_tool(
            "handoff_thread",
            &json!({ "sourceThreadId": "source", "intent": "switch", "agentKind": "other",
                     "presentationMode": "gui", "config": { "model": "next" },
                     "operationKey": "operation-2" }),
            &caller("source"),
        )
        .expect_err("own thread");
    assert!(
        own.starts_with("You cannot switch the provider of"),
        "{own}"
    );
    source(&server, json!({ "status": "launching" }));
    assert_eq!(
        handoff(&server, json!({ "operationKey": "operation-3" })).expect_err("launching"),
        "Choose a saved, non-archived thread that has finished starting."
    );
    assert!(sent(&calls, "startThread").is_empty());
}

#[test]
fn a_refused_launch_removes_the_new_thread() {
    let (_dir, server, calls) = fake_mcp(|method, _| match method {
        "startThread" => Err("launch refused".to_owned()),
        "closeThread" => Ok(Value::Null),
        other => reply(other, true),
    });
    source(&server, json!({}));
    let error = handoff(&server, json!({ "intent": "fork" })).expect_err("refused");
    assert!(error.contains("launch refused"), "{error}");
    let start = sent(&calls, "startThread").remove(0);
    let id = start["threadId"].as_str().expect("id");
    assert!(server.require_thread(id).is_err(), "row left behind");
    assert!(row(&server, "source")["groupId"].is_null());
}
