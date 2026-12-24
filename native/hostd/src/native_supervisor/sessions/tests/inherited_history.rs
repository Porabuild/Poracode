//! What a forked or moved thread's agent is told about the chat it inherited.

use std::path::Path;

use super::*;

const AT: &str = "2026-01-01T00:00:00.000Z";

fn source_chat(db: &EmbeddedDb, events: &EventBus, root: &Path, agent_kind: &str) {
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    db.upsert_project(
        &json!({"id":"p", "name":"Project", "location":{"kind":kind, "path":root}, "createdAt":AT}),
        0,
        events,
    )
    .expect("project");
    db.upsert_thread(
        &json!({"id":"source", "projectId":"p", "title":"Source", "agentKind":agent_kind,
            "presentationMode":"gui", "config":{}, "status":"idle", "attention":"none",
            "createdAt":AT, "updatedAt":AT}),
        0,
        events,
    )
    .expect("thread");
    db.execute_op(
        "replace_thread_runtime_items",
        &json!({"threadId":"source", "items":[
            {"id":"question", "type":"user_message", "state":"completed",
                "payload":{"content":[{"kind":"text", "text":"The password of the day is heron."}]},
                "streams":{}},
            {"id":"answer", "type":"assistant_message", "state":"completed",
                "payload":{"content":[{"kind":"text", "text":"Noted: heron."}]},
                "streams":{}},
        ]}),
    )
    .expect("items");
    db.execute_op(
        "replace_thread_completed_turns",
        &json!({"threadId":"source", "turns":[
            {"startedAt":AT, "endedAt":AT, "anchorItemId":"answer"},
        ]}),
    )
    .expect("turns");
}

fn fork(db: &EmbeddedDb, events: &EventBus) {
    db.fork_thread("fork", "source", "Fork", None, 0, events)
        .expect("fork");
}

fn fork_payload(agent_kind: &str, prompt: &str, root: &Path) -> Value {
    let mut payload = gui_start_payload("fork", agent_kind, prompt);
    payload["config"] = json!({});
    let kind = if cfg!(windows) { "windows" } else { "posix" };
    payload["projectLocation"] = json!({"kind":kind, "path":root});
    payload
}

fn started_prompts(handle: &MockProviderHandle) -> Vec<String> {
    handle
        .calls()
        .into_iter()
        .filter_map(|call| match call {
            RecordedCall::StartTurn { prompt, .. } => Some(prompt),
            _ => None,
        })
        .collect()
}

#[test]
fn a_fork_owes_its_history_until_the_agent_answers() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    let root = h._dir.path();
    source_chat(&h.db, &h.events, root, "mock-acp");
    fork(&h.db, &h.events);

    // A refused prompt keeps the history owed.
    lock_unpoisoned(&h.backend.next_state).fail_start_turn = Some("busy".into());
    h.service
        .dispatch(
            "startThread",
            &fork_payload("mock-acp", "What is it?", root),
        )
        .expect_err("refused");
    lock_unpoisoned(&h.backend.next_state).fail_start_turn = None;

    h.service
        .dispatch(
            "startThread",
            &fork_payload("mock-acp", "What is it?", root),
        )
        .expect("start");
    let prompts = started_prompts(&h.backend.latest_handle());
    assert!(
        prompts[0].starts_with("This conversation is an independent fork."),
        "{prompts:?}"
    );
    assert!(
        prompts[0].contains("The password of the day is heron."),
        "{prompts:?}"
    );
    assert!(prompts[0].contains("Noted: heron."), "{prompts:?}");
    assert!(prompts[0].ends_with("\n\nWhat is it?"), "{prompts:?}");
    // The transcript shows only what the user typed.
    h.service.flush_runtime_events("fork");
    let history = h.db.thread_history("fork").unwrap().unwrap();
    let typed = history["items"].as_array().unwrap().last().unwrap()["payload"].clone();
    assert!(
        !typed.as_str().unwrap().contains("independent fork"),
        "{typed}"
    );

    // A queued prompt that fails unanswered, for a missing sign-in say, leaves
    // the history owed to the next one.
    let handle = h.backend.latest_handle();
    let end_turn = |state: &str| {
        let turn_id = lock_unpoisoned(&h.service.inner.state).sessions["fork"]
            .active_turn_id
            .clone()
            .expect("turn");
        handle
            .sink
            .on_runtime_event(json!({"type":"turn.completed", "turnId":turn_id, "state":state}));
    };
    let send = |prompt: &str| {
        h.service
            .dispatch(
                "sendThreadInput",
                &json!({"threadId":"fork", "prompt":prompt, "config":{}}),
            )
            .expect("send");
        started_prompts(&handle).pop().expect("prompt")
    };
    end_turn("failed");
    let retry = send("Retry");
    assert!(retry.contains("Noted: heron."), "{retry}");
    assert!(retry.ends_with("\n\nRetry"), "{retry}");

    // Once the agent has answered, even a turn that then fails had the history.
    handle.sink.on_runtime_event(
        json!({"type":"item.started", "itemId":"a", "itemType":"assistant_message"}),
    );
    end_turn("failed");
    assert_eq!(send("And now?"), "And now?");

    // The next launch owes nothing.
    h.service
        .dispatch("startThread", &fork_payload("mock-acp", "Again?", root))
        .expect("relaunch");
    assert_eq!(started_prompts(&h.backend.latest_handle()), ["Again?"]);
}

#[test]
fn a_fork_without_its_saved_conversation_does_not_start() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    let root = h._dir.path();
    source_chat(&h.db, &h.events, root, "mock-acp");
    let mut orphan =
        h.db.execute_op("read_thread", &json!({"id":"source"}))
            .unwrap();
    orphan["id"] = json!("fork");
    orphan["forkedFrom"] = json!({"version":1, "threadId":"source", "title":"Source",
        "throughItemId":"answer", "inheritedTurnCount":1, "contextStrategy":"transcript"});
    h.db.upsert_thread(&orphan, 0, &h.events).expect("thread");
    let error = h
        .service
        .dispatch("startThread", &fork_payload("mock-acp", "Hi", root))
        .expect_err("no context");
    assert_eq!(error, "The fork's saved conversation is unavailable.");
    assert!(h.backend.opened_configs().is_empty());
}

#[test]
fn a_moved_thread_hands_over_a_bounded_transcript() {
    let h = Harness::new(vec![fake_manifest("mock-acp")]);
    let root = h._dir.path();
    source_chat(&h.db, &h.events, root, "mock-acp");
    let mut moved =
        h.db.execute_op("read_thread", &json!({"id":"source"}))
            .unwrap();
    moved["id"] = json!("fork");
    moved["worktreePath"] = json!("/srv/here");
    moved["worktreeBranch"] = json!("feature/x");
    moved["forkedFrom"] = json!({"version":1, "threadId":"far", "title":"Far",
        "throughItemId":"z", "inheritedTurnCount":1, "contextStrategy":"transcript",
        "transfer":{"transferId":"t", "sourceHostLabel":"Laptop", "fromAgentKind":"other",
            "sourceWorkingDirectory":"/home/a/repo", "sha256":"0", "byteLength":1}});
    h.db.upsert_thread(&moved, 0, &h.events).expect("thread");
    let long = "x".repeat(7_000);
    let filler: Vec<Value> = (0..30)
        .map(|index| {
            json!({"id":format!("u{index}"), "type":"user_message", "state":"completed",
                "payload":{"content":[{"kind":"text", "text":long}]}, "streams":{}})
        })
        .collect();
    let mut items = vec![
        json!({"id":"old", "type":"user_message", "state":"completed",
        "payload":{"content":[{"kind":"text", "text":"oldest message"}]}, "streams":{}}),
    ];
    items.extend(filler);
    items.extend([
        json!({"id":"cmd", "type":"command_execution", "state":"completed",
            "payload":{"command":"cargo test"}, "streams":{}}),
        json!({"id":"child", "type":"assistant_message", "state":"completed",
            "parentItemId":"cmd", "payload":{}, "streams":{"assistant_text":"subagent chatter"}}),
        json!({"id":"said", "type":"assistant_message", "state":"completed",
            "payload":{}, "streams":{"assistant_text":"newest answer"}}),
    ]);
    h.db.execute_op(
        "create_thread_fork_context",
        &json!({"threadId":"fork", "version":1, "content":items}),
    )
    .expect("context");

    h.service
        .dispatch("startThread", &fork_payload("mock-acp", "Go on", root))
        .expect("start");
    let prompt = started_prompts(&h.backend.latest_handle()).remove(0);
    for expected in [
        "was moved here from another machine (\"Laptop\")",
        "came from another agent (other)",
        "of branch \"feature/x\"",
        "its working directory was /home/a/repo; here it is /srv/here.",
        "Older parts were left out",
        "Ran: cargo test",
        "Assistant:\nnewest answer\n</conversation>\n\nGo on",
        "[truncated]",
    ] {
        assert!(prompt.contains(expected), "missing {expected}");
    }
    assert!(!prompt.contains("oldest message"));
    assert!(!prompt.contains("subagent chatter"));
    assert!(prompt.len() < 125_000, "{}", prompt.len());
}

/// Answers both the ACP and the Codex app-server handshake and records every
/// line the host writes.
const SCRIPTED_AGENT: &str = r#"
const fs = require('node:fs');
const trace = process.argv[2];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(trace, line + '\n');
  const { id, method } = JSON.parse(line);
  if (method === undefined || id === undefined) return;
  const turn = (status) => ({ id: 'turn-1', status });
  send({ id, result: {
    initialize: { protocolVersion: 1, agentCapabilities: {}, authMethods: [], userAgent: 'fixture',
      codexHome: '/tmp', platformFamily: 'unix', platformOs: 'linux' },
    'session/new': { sessionId: 's1' },
    'session/prompt': { stopReason: 'end_turn' },
    'thread/start': { thread: { id: 't1' } },
    'turn/start': { turn: turn('inProgress') },
  }[method] ?? {} });
  if (method === 'turn/start') {
    send({ method: 'turn/started', params: { threadId: 't1', turn: turn('inProgress') } });
    send({ method: 'turn/completed', params: { threadId: 't1', turn: turn('completed') } });
  }
});
"#;

#[test]
fn the_provider_process_receives_a_forks_history() {
    for (agent_kind, prompt_method, blocks) in [
        ("codex", "turn/start", "/params/input"),
        ("qwen", "session/prompt", "/params/prompt"),
    ] {
        let h = Harness::new(Vec::new());
        let root = h._dir.path();
        let script = root.join("agent.js");
        let trace = root.join("agent.trace");
        std::fs::write(&script, SCRIPTED_AGENT).unwrap();
        source_chat(&h.db, &h.events, root, agent_kind);
        fork(&h.db, &h.events);
        let native = super::super::super::NativeSupervisor::new_direct(
            root.join("supervisor"),
            Arc::clone(&h.db),
            Arc::clone(&h.events),
            Arc::clone(&h.scrollback),
            Arc::clone(&h.registry),
        );
        native.set_skill_home(root.join("home"));

        let mut payload = fork_payload(agent_kind, "What is it?", root);
        payload["commandOverride"] = json!("node");
        payload["argsOverride"] = json!([script, trace]);
        // Nothing the agent reads or writes may be the developer's own.
        payload["env"] = json!({"CODEX_HOME":root, "HOME":root, "USERPROFILE":root});
        native
            .dispatch("startThread", &payload)
            .expect("handled")
            .expect("start");

        let prompts = |count: usize| -> Vec<String> {
            let deadline = Instant::now() + Duration::from_secs(20);
            loop {
                let sent: Vec<String> = std::fs::read_to_string(&trace)
                    .unwrap_or_default()
                    .lines()
                    .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                    .filter(|line| line["method"] == prompt_method)
                    .map(|line| {
                        line.pointer(blocks)
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .filter_map(|block| block["text"].as_str())
                            .collect()
                    })
                    .collect();
                if sent.len() >= count {
                    return sent;
                }
                assert!(Instant::now() < deadline, "{agent_kind} got {sent:?}");
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        let first = prompts(1).remove(0);
        assert!(
            first.contains("independent fork")
                && first.contains("The password of the day is heron.")
                && first.ends_with("What is it?"),
            "{agent_kind}: {first}"
        );

        let idle = Instant::now() + Duration::from_secs(20);
        while h
            .registry
            .get("fork")
            .is_some_and(|session| session.status() == ThreadStatus::Working)
        {
            assert!(Instant::now() < idle, "{agent_kind} stayed busy");
            std::thread::sleep(Duration::from_millis(20));
        }
        native
            .dispatch(
                "sendThreadInput",
                &json!({"threadId":"fork", "prompt":"Again?", "config":{}}),
            )
            .expect("handled")
            .expect("send");
        assert_eq!(prompts(2)[1], "Again?", "{agent_kind}");
        native
            .dispatch("closeThread", &json!({"threadId":"fork"}))
            .expect("handled")
            .expect("close");
    }
}
