//! Ported from the deleted `mcp/tools/threads.test.ts`.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::super::tests::{caller, fake_mcp, methods, seed_thread};
use super::*;

fn call(
    mcp: &AppControlsMcpServer,
    name: &str,
    args: Value,
    identity: &McpThreadIdentity,
) -> Result<Value, String> {
    mcp.dispatch_tool(name, &args, identity)
}

#[test]
fn threads_are_listed_with_live_status_filters_and_pages() {
    let (_dir, mcp, _) = fake_mcp(|method, _| {
        Ok(match method {
            "getThreadSnapshots" => json!([{"threadId": "b", "status": "working",
                                             "attention": "none"}]),
            _ => Value::Null,
        })
    });
    let config = json!({"model": "m", "effort": "high"});
    seed_thread(&mcp, "a", json!({"config": config, "done": true}));
    seed_thread(&mcp, "b", json!({}));
    seed_thread(&mcp, "c", json!({"worktreePath": "/trees/c"}));
    let identity = caller("a");

    let page = call(&mcp, "list_threads", json!({"limit": 2}), &identity).unwrap();
    assert_eq!(page["count"], 3);
    assert_eq!(page["nextOffset"], 2);
    assert_eq!(page["threads"][0]["projectName"], "Project");
    let first = &page["threads"][0];
    assert!(first.get("config").is_none());
    assert_eq!(
        (&first["model"], &first["effort"]),
        (&json!("m"), &json!("high"))
    );
    assert_eq!(
        (&first["done"], &first["archived"]),
        (&json!(true), &json!(false))
    );
    for (project, count) in [("p", 3), ("other", 0)] {
        let found = call(
            &mcp,
            "list_threads",
            json!({"projectId": project}),
            &identity,
        )
        .unwrap();
        assert_eq!(found["count"], count);
    }

    let working = call(
        &mcp,
        "list_threads",
        json!({"status": "working"}),
        &identity,
    )
    .unwrap();
    assert_eq!(working["threads"][0]["threadId"], "b");

    let here = call(
        &mcp,
        "list_threads",
        json!({"currentWorktree": true}),
        &identity,
    )
    .unwrap();
    assert_eq!(here["count"], 2);

    for bad in [json!({"limit": 201}), json!({"projectID": "p"})] {
        assert!(call(&mcp, "list_threads", bad, &identity).is_err());
    }
    let current = call(&mcp, "get_current_thread", json!({}), &identity).unwrap();
    assert_eq!(current["threadId"], "a");
}

#[test]
fn a_transcript_page_holds_conversation_text_only() {
    let (_dir, mcp, _) = fake_mcp(|_, _| Ok(Value::Null));
    seed_thread(&mcp, "t", json!({}));
    let item = |id: &str, kind: &str, text: &str| {
        json!({"type": "item.started", "threadId": "t", "itemId": id, "itemType": kind,
               "payload": {"content": [{"kind": "text", "text": text}]}})
    };
    mcp.db
        .apply_thread_runtime_events(
            "t",
            &[
                item("u", "user_message", "question"),
                item("x", "tool_call", "hidden"),
                item("a", "assistant_message", &"é".repeat(600)),
            ],
            &mcp.events,
        )
        .expect("seed transcript");

    let page = call(
        &mcp,
        "read_thread",
        json!({"threadId": "t", "maxChars": 500}),
        &caller("other"),
    )
    .unwrap();
    assert_eq!(page["messageCount"], 2, "{page}");
    assert_eq!(page["items"][0]["text"], "question");
    assert_eq!(page["items"][1]["truncated"], true);
    assert_eq!(
        page["items"][1]["text"].as_str().unwrap().chars().count(),
        501
    );
}

#[test]
fn a_thread_cannot_act_on_its_own_turn() {
    let (_dir, mcp, calls) = fake_mcp(|_, _| Ok(Value::Null));
    seed_thread(&mcp, "me", json!({}));
    let identity = caller("me");
    for (name, args) in [
        ("stop_thread", json!({"threadId": "me"})),
        ("interrupt_thread", json!({"threadId": "me"})),
        ("wait_for_thread", json!({"threadIds": ["me"]})),
        (
            "send_to_thread",
            json!({"threadId": "me", "prompt": "x", "interruptFirst": true}),
        ),
    ] {
        let error = call(&mcp, name, args, &identity).expect_err(name);
        assert!(error.contains("your own thread"), "{name}: {error}");
    }
    assert!(methods(&calls).is_empty());
}

#[test]
fn sending_resumes_a_saved_session_that_is_not_running() {
    let (_dir, mcp, calls) = fake_mcp(|method, _| match method {
        "sendThreadInput" => Err("Unknown thread session: t".to_owned()),
        _ => Ok(Value::Null),
    });
    seed_thread(
        &mcp,
        "t",
        json!({"sessionRef": {"providerSessionId": "saved",
                              "discoveredAt": "2026-01-01T00:00:00.000Z"}}),
    );
    seed_thread(&mcp, "lost", json!({}));
    let identity = caller("me");

    let sent = call(
        &mcp,
        "send_to_thread",
        json!({"threadId": "t", "prompt": "go on"}),
        &identity,
    )
    .unwrap();
    assert_eq!(sent["resumed"], true);
    let (method, launch) = calls.lock().unwrap().last().cloned().unwrap();
    assert_eq!(method, "startThread");
    assert_eq!(launch["prompt"], "go on");
    assert_eq!(launch["sessionRef"]["providerSessionId"], "saved");
    assert_eq!(launch["config"]["model"], "m");

    let error = call(
        &mcp,
        "send_to_thread",
        json!({"threadId": "lost", "message": "go on"}),
        &identity,
    )
    .unwrap_err();
    assert!(error.contains("no live or resumable session"), "{error}");
    for bad in [
        json!({"threadId": "t"}),
        json!({"threadId": "t", "prompt": "a", "message": "b"}),
    ] {
        assert!(call(&mcp, "send_to_thread", bad, &identity).is_err());
    }
}

#[test]
fn waiting_returns_once_a_thread_settles() {
    let (_dir, mcp, _) = fake_mcp(|method, _| {
        Ok(match method {
            "getThreadSnapshots" => json!([{"threadId": "busy", "status": "working",
                                             "attention": "none"}]),
            _ => Value::Null,
        })
    });
    seed_thread(&mcp, "busy", json!({}));
    seed_thread(&mcp, "done", json!({"status": "finished"}));
    let waited = call(
        &mcp,
        "wait_for_thread",
        json!({"threadIds": ["busy", "done"]}),
        &caller("me"),
    )
    .unwrap();
    assert_eq!(waited["timedOut"], false);
    assert_eq!(waited["settled"], json!(["done"]));
    assert_eq!(waited["statuses"]["busy"]["status"], "working");
    let mut limited = caller("me");
    limited.wait_seconds = Some(1);
    let elapsed = call(
        &mcp,
        "wait_for_thread",
        json!({"threadIds":["busy"], "timeoutSeconds": 2}),
        &limited,
    )
    .unwrap();
    assert_eq!(elapsed["timedOut"], true);
    assert_eq!(elapsed["statuses"]["busy"]["status"], "working");
    assert_eq!(elapsed["settled"], json!([]));
    assert!(
        elapsed["note"]
            .as_str()
            .unwrap()
            .contains("wait_for_thread again")
    );
    for bad in [
        json!({"threadIds": []}),
        json!({"threadIds": ["missing"]}),
        json!({"threadIds": ["done"], "timeoutSeconds": 1801}),
    ] {
        assert!(call(&mcp, "wait_for_thread", bad, &caller("me")).is_err());
    }
}

#[test]
fn updating_metadata_uses_the_host_thread_rules() {
    let (_dir, mcp, calls) = fake_mcp(|_, _| Ok(Value::Null));
    let group = json!({"groupId": "g", "groupName": "g"});
    seed_thread(&mcp, "a", group.clone());
    seed_thread(&mcp, "b", group);
    let identity = caller("me");
    let updated = call(
        &mcp,
        "update_thread",
        json!({"threadId": "a", "rename": "New", "done": true, "ungroup": true}),
        &identity,
    )
    .unwrap();
    assert_eq!(updated["applied"], json!(["rename", "ungroup", "done"]));
    assert_eq!(methods(&calls), ["closeThread"]);
    let thread = mcp.require_thread("a").unwrap();
    assert_eq!(thread["title"], "New");
    assert_eq!(thread["done"], true);
    // A pair dissolves together.
    assert!(mcp.require_thread("b").unwrap()["groupId"].is_null());
    for bad in [
        json!({"threadId": "a"}),
        json!({"threadId": "a", "workspaceId": "w"}),
        json!({"threadId": "a", "group": "x", "ungroup": true}),
        json!({"threadId": "b", "ungroup": true}),
        json!({"threadId": "a", "title": "ignored"}),
    ] {
        assert!(
            call(&mcp, "update_thread", bad.clone(), &identity).is_err(),
            "{bad}"
        );
    }
}

#[test]
fn only_terminals_of_the_callers_checkout_are_readable() {
    let (_dir, mcp, _) = fake_mcp(|method, payload| {
        Ok(match method {
            "getTerminalShellSnapshots" => json!([
                {"terminalId": "shell:here", "outputLength": 3,
                 "projectLocation": {"kind": "posix", "path": "/repo/"}},
                {"terminalId": "shell:there", "outputLength": 3, "worktreePath": "/trees/a",
                 "projectLocation": {"kind": "posix", "path": "/trees/a"}},
            ]),
            "readTerminalScrollback" => {
                assert_eq!(payload["threadId"], "shell:here");
                json!("x".repeat(SCROLLBACK_MAX_CHARS + 1))
            }
            _ => Value::Null,
        })
    });
    seed_thread(&mcp, "me", json!({}));
    let identity = caller("me");
    let listed = call(&mcp, "list_terminals", json!({}), &identity).unwrap();
    assert_eq!(listed["count"], 1);
    let read = call(
        &mcp,
        "read_terminal",
        json!({"terminalId": "shell:here"}),
        &identity,
    )
    .unwrap();
    assert_eq!(read["truncated"], true);
    assert_eq!(read["length"], SCROLLBACK_MAX_CHARS);
    assert!(
        call(
            &mcp,
            "read_terminal",
            json!({"terminalId": "shell:there"}),
            &identity
        )
        .is_err()
    );
}

#[test]
fn a_prompt_sent_with_segments_reaches_the_runtime() {
    let (dir, mcp, calls) = fake_mcp(|_, _| Ok(Value::Null));
    seed_thread(&mcp, "me", json!({}));
    seed_thread(&mcp, "t", json!({}));
    let file = dir.path().join("shot.png");
    std::fs::write(&file, "png").unwrap();
    let attached = json!([{ "kind": "attachment", "path": file }]);
    let relative = json!([{ "kind": "attachment", "path": "shot.png" }]);
    let missing = json!([{ "kind": "attachment", "path": dir.path().join("none.png") }]);
    let sends = [
        (
            "send_to_thread",
            json!({ "threadId": "t", "interruptFirst": true }),
        ),
        (
            "thread_follow_ups",
            json!({ "threadId": "t", "action": "enqueue" }),
        ),
        (
            "thread_follow_ups",
            json!({ "threadId": "t", "action": "edit", "id": "f" }),
        ),
    ];
    for (name, args) in &sends {
        let mut args = args.clone();
        args["prompt"] = json!("look");
        for bad in [&relative, &missing] {
            args["segments"] = bad.clone();
            let error = call(&mcp, name, args.clone(), &caller("me")).unwrap_err();
            assert!(error.contains("absolute path"), "{name}: {error}");
        }
        // A refused attachment leaves the running turn alone.
        assert!(calls.lock().unwrap().is_empty(), "{name}");
        args["segments"] = attached.clone();
        call(&mcp, name, args, &caller("me")).unwrap();
        let sent = calls.lock().unwrap().pop().unwrap().1;
        assert_eq!(
            sent["segments"][0]["mimeType"], "image/png",
            "{name}: {sent}"
        );
        assert_eq!(
            sent["segments"][1],
            json!({ "kind": "text", "content": "look" }),
            "{name}: {sent}"
        );
        calls.lock().unwrap().clear();
    }
}

#[test]
fn thread_config_mode_rejects_unrecognized_values_on_app_controls() {
    let (_dir, mcp, _) = fake_mcp(|_, _| Ok(Value::Null));
    seed_thread(&mcp, "t", json!({}));
    let identity = caller("me");

    for (tool, args) in [
        (
            "create_thread",
            json!({
                "projectId": "p",
                "prompt": "hi",
                "agentKind": "antigravity",
                "config": { "model": "gemini-3.5-pro", "mode": "auto" }
            }),
        ),
        (
            "send_to_thread",
            json!({
                "threadId": "t",
                "prompt": "hi",
                "config": { "model": "m", "mode": "auto" }
            }),
        ),
        (
            "thread_follow_ups",
            json!({
                "threadId": "t",
                "action": "enqueue",
                "prompt": "hi",
                "config": { "model": "m", "mode": "auto" }
            }),
        ),
        (
            "thread_transfer",
            json!({
                "threadId": "t",
                "action": "move",
                "destinationProjectId": "p2",
                "operationKey": "transfer-mode-01",
                "agent": { "kind": "antigravity", "config": { "model": "m", "mode": "auto" } }
            }),
        ),
        (
            "set_project_draft_config",
            json!({
                "projectId": "p",
                "operationKey": "draft-mode-01",
                "lastDraftConfig": { "agentKind": "antigravity", "model": "m", "mode": "auto" }
            }),
        ),
        (
            "set_project_draft_config",
            json!({
                "projectId": "p",
                "operationKey": "draft-mode-02",
                "lastDraftConfig": { "agentKind": "antigravity", "model": "m", "mode": null }
            }),
        ),
    ] {
        let error = call(&mcp, tool, args, &identity).unwrap_err();
        assert!(
            error.contains("mode") || error.contains("one of"),
            "{tool}: {error}"
        );
    }
}

#[test]
fn http_wait_cancellation_is_silent_and_bound_to_the_session_and_typed_id() {
    let (seen, started) = std::sync::mpsc::channel();
    let (release, blocked) = std::sync::mpsc::channel();
    let blocked = Mutex::new(blocked);
    let (_dir, mcp, _) = fake_mcp(move |method, _| {
        if method == "getThreadSnapshots" {
            let _ = seen.send(());
            let _ = blocked.lock().unwrap().recv_timeout(Duration::from_secs(2));
            return Ok(json!([{"threadId":"busy","status":"working"}]));
        }
        Ok(Value::Null)
    });
    seed_thread(&mcp, "busy", json!({}));
    let post = |session: &str, body: Value| {
        mcp.handle_http_request(
            "POST",
            "/mcp",
            "",
            &[
                ("host".into(), "localhost".into()),
                ("authorization".into(), "Bearer secret-mcp-token".into()),
                ("mcp-session-id".into(), session.into()),
            ],
            body.to_string().as_bytes(),
        )
    };
    thread::scope(|scope| {
        let wait = scope.spawn(|| {
            post(
                "mine",
                json!({
                    "jsonrpc":"2.0","id":7,"method":"tools/call",
                    "params":{"name":"poracode_read","arguments":{"operation":"wait_for_thread",
                        "params":{"threadIds":["busy"],"timeoutSeconds":4}}}
                }),
            )
        });
        started.recv_timeout(Duration::from_secs(2)).unwrap();
        for (session, id) in [
            ("other", json!(7)),
            ("mine", json!("7")),
            ("mine", json!(null)),
            ("mine", json!(false)),
            ("mine", json!(7.0)),
        ] {
            let quiet = post(
                session,
                json!([
                    {"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":id}},
                    {"jsonrpc":"2.0","method":"notifications/progress"},
                    {"jsonrpc":"2.0","method":"tools/call"}
                ]),
            );
            assert_eq!(quiet.status, 202);
            assert!(quiet.body.is_empty());
            let waits = mcp.waits.lock().unwrap();
            assert_eq!(
                waits.values().next().unwrap().load(Ordering::Acquire),
                session == "mine" && id.is_number()
            );
        }
        release.send(()).unwrap();
        let response = wait.join().unwrap();
        let reply: Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(reply["id"], 7);
        assert_eq!(reply["result"]["isError"], true);
        assert!(reply.to_string().contains("cancelled"));
    });
    assert!(mcp.waits.lock().unwrap().is_empty());
}

#[test]
fn unwinding_a_wait_releases_its_registration() {
    let (_dir, mcp, _) = fake_mcp(|method, _| {
        if method == "getThreadSnapshots" {
            std::panic::resume_unwind(Box::new("aborted snapshot"))
        }
        Ok(Value::Null)
    });
    seed_thread(&mcp, "busy", json!({}));
    let mut identity = caller("parent");
    identity.wait_key = Some(WaitKey(
        "grant".into(),
        "session".into(),
        poracode_mcp_relay::messages::id_key(&json!(1)).unwrap(),
    ));
    let failure = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = mcp.wait_for_thread(&json!({"threadIds":["busy"]}), &identity);
    }));
    assert!(failure.is_err());
    assert_eq!(mcp.active_waits.load(Ordering::Relaxed), 0);
    assert!(mcp.waits.lock().unwrap().is_empty());
}

#[test]
fn unkeyed_waits_share_the_admission_limit_without_a_cancellation_key() {
    let (seen, started) = std::sync::mpsc::sync_channel(1);
    let (release, blocked) = std::sync::mpsc::sync_channel(1);
    let blocked = Mutex::new(blocked);
    let (_dir, mcp, _) = fake_mcp(move |method, _| {
        if method == "getThreadSnapshots" {
            seen.try_send(()).unwrap();
            blocked
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(5))
                .unwrap();
        }
        Ok(Value::Null)
    });
    seed_thread(&mcp, "done", json!({"status":"finished"}));
    let wait = |id: Value| {
        let response = mcp.handle_http_request(
            "POST",
            "/mcp",
            "",
            &[
                ("host".into(), "localhost".into()),
                ("authorization".into(), "Bearer secret-mcp-token".into()),
            ],
            json!({"jsonrpc":"2.0","id":id,"method":"tools/call",
            "params":{"name":"wait_for_thread","arguments":{"threadIds":["done"]}}})
            .to_string()
            .as_bytes(),
        );
        serde_json::from_slice::<Value>(&response.body).unwrap()
    };
    let limit = crate::shutdown::MAX_INCOMING_SOCKETS / 2;
    // Leave just one slot without starting a pool of blocked test threads.
    mcp.active_waits.store(limit - 1, Ordering::Relaxed);
    thread::scope(|scope| {
        let last = scope.spawn(|| wait(Value::Null));
        started.recv_timeout(Duration::from_secs(3)).unwrap();
        assert_eq!(mcp.active_waits.load(Ordering::Relaxed), limit);
        assert!(mcp.waits.lock().unwrap().is_empty());
        for id in [Value::Null, json!(false), json!("valid")] {
            let refused = wait(id);
            assert_eq!(refused["result"]["isError"], true);
            assert!(refused.to_string().contains("Too many active waits"));
        }
        release.send(()).unwrap();
        assert_ne!(last.join().unwrap()["result"]["isError"], true);
    });
    assert_eq!(mcp.active_waits.load(Ordering::Relaxed), limit - 1);
}
