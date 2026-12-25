#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::io::{Read, Write};
use std::sync::mpsc::{Receiver, channel};

use poracode_framing::{FrameLimit, encode_json_frame};

use super::*;
use crate::durable::tests::test_services;
use crate::supervisor_bridge::SupervisorBridgeAddress;

const AT: &str = "2026-01-01T00:00:00.000Z";

fn read_frame(stream: &mut TcpStream) -> Option<Value> {
    let mut size = [0; 4];
    stream.read_exact(&mut size).ok()?;
    let mut kind = [0];
    stream.read_exact(&mut kind).ok()?;
    let mut payload = vec![0; u32::from_be_bytes(size) as usize];
    stream.read_exact(&mut payload).ok()?;
    serde_json::from_slice(&payload).ok()
}

fn write_frame(stream: &mut TcpStream, value: &Value) {
    let frame = encode_json_frame(FrameLimit::new(1_000_000), value.to_string().as_bytes())
        .expect("encode frame");
    stream.write_all(&frame).expect("write frame");
}

/// Services whose supervisor answers with `reply`, and the requests it got.
pub(crate) fn launching(
    dir: &Path,
    mut reply: impl FnMut(&str) -> Result<Value, &'static str> + Send + 'static,
) -> (
    Arc<DurableServices>,
    crate::ownership::OwnerLease,
    Receiver<(String, Value)>,
) {
    launching_with_payload(dir, move |method, _| reply(method))
}

pub(crate) fn launching_with_payload(
    dir: &Path,
    mut reply: impl FnMut(&str, &Value) -> Result<Value, &'static str> + Send + 'static,
) -> (
    Arc<DurableServices>,
    crate::ownership::OwnerLease,
    Receiver<(String, Value)>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind supervisor");
    let address = listener.local_addr().expect("supervisor address");
    let (send, requests) = channel();
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("accept supervisor");
        let _hello = read_frame(&mut stream);
        write_frame(
            &mut stream,
            &json!({"kind": "hello", "protocolVersion": 1, "role": "supervisor"}),
        );
        while let Some(request) = read_frame(&mut stream) {
            let method = request["type"].as_str().unwrap_or_default().to_owned();
            let answer = match reply(&method, &request["payload"]) {
                Ok(data) => json!({"replyTo": request["id"], "ok": true, "data": data}),
                Err(error) => json!({"replyTo": request["id"], "ok": false, "error": error}),
            };
            let _ = send.send((method, request["payload"].clone()));
            write_frame(&mut stream, &answer);
        }
    });
    let (mut svc, lease) = test_services(dir);
    let bridge = SupervisorBridgeClient::connect(SupervisorBridgeAddress::Tcp(address), "test")
        .expect("connect supervisor");
    Arc::get_mut(&mut svc)
        .expect("unique service")
        .supervisor_bridge = Some(Arc::new(bridge));
    (svc, lease, requests)
}

fn statuses() -> Value {
    let agent = json!({"kind": "codex", "capabilities": {
        "approvalPolicies": [{"id": "on-request"}, {"id": "never"}],
        "sandboxModes": [{"id": "danger-full-access"}],
    }});
    json!({"windows": [agent], "wsl": []})
}

pub(in crate::durable) fn add_due(svc: &DurableServices, automation: Value) {
    let mut task = json!({
        "id": "s", "name": "Nightly check", "prompt": "Check", "agentKind": "codex",
        "config": {"model": "m"},
        "recurrence": {"kind": "once", "runAt": AT},
        "enabled": true, "nextRunAt": AT, "createdAt": AT, "updatedAt": AT
    });
    if !automation.is_null() {
        task["automation"] = automation;
    }
    svc.db
        .upsert_schedule(&task, &svc.events)
        .expect("save schedule");
}

fn heartbeat() -> Value {
    let mut automation = serde_json::to_value(super::super::schedule_input::Automation::default())
        .expect("automation");
    automation["mode"] = json!({"kind": "heartbeat", "targetThreadId": "t"});
    automation
}

fn add_target(svc: &DurableServices, dir: &Path, archived: bool) {
    let project = svc.db.ensure_home_project(&svc.events).expect("home");
    svc.db
        .upsert_thread(
            &json!({
                "id": "t", "projectId": project["id"], "title": "Kept", "agentKind": "codex",
                "config": {}, "status": "inactive", "attention": "none",
                "canResumeWithConfig": true, "archived": archived, "done": false,
                "starred": false, "presentationMode": "gui",
                "sessionRef": {"providerSessionId": "saved", "discoveredAt": AT},
                "createdAt": AT, "updatedAt": AT
            }),
            0,
            &svc.events,
        )
        .expect("add target");
    assert!(dir.join("state.sqlite").is_file());
}

fn run(svc: &DurableServices) -> Value {
    svc.db
        .execute_op("read_schedule_runs", &json!({"scheduleId": "s"}))
        .expect("runs")[0]
        .clone()
}

fn thread_row(svc: &DurableServices, id: &Value) -> Value {
    svc.db
        .execute_op("read_thread", &json!({"id": id}))
        .expect("thread")
}

#[test]
fn a_run_starts_an_unattended_gui_thread_in_home() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease, requests) = launching(tmp.path(), |method| {
        Ok(if method == "getAgentStatuses" {
            statuses()
        } else {
            json!({})
        })
    });
    add_due(&svc, Value::Null);

    assert_eq!(svc.tick_schedules_once(now_ms()).expect("tick").launched, 1);

    let run = run(&svc);
    assert_eq!(run["status"], "running");
    assert_eq!(run["result"], Value::Null);
    assert_eq!(run["automationSnapshot"]["mode"]["kind"], "new-thread");
    let thread = thread_row(&svc, &run["threadId"]);
    assert_eq!(thread["title"], "Nightly check");
    assert_eq!(thread["presentationMode"], "gui");
    assert_eq!(thread["projectId"], crate::db::HOME_PROJECT_ID);

    assert_eq!(requests.recv().expect("statuses").0, "getAgentStatuses");
    let (method, start) = requests.recv().expect("start");
    assert_eq!(method, "startThread");
    assert_eq!(start["threadId"], run["threadId"]);
    assert_eq!(start["presentationMode"], "gui");
    assert_eq!(start["prompt"], "Check");
    assert!(start["projectLocation"]["path"].is_string());
    assert_eq!(start["initialSize"], json!({"cols": 120, "rows": 30}));
    assert_eq!(
        start["config"],
        json!({"model": "m", "approvalPolicy": "never", "sandboxMode": "danger-full-access"})
    );
}

#[test]
fn a_refused_start_removes_the_new_thread() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease, requests) = launching(tmp.path(), |method| match method {
        "startThread" => Err("agent is not installed"),
        _ => Ok(json!({})),
    });
    add_due(&svc, Value::Null);

    assert_eq!(svc.tick_schedules_once(now_ms()).expect("tick").failed, 1);

    let run = run(&svc);
    assert_eq!(run["status"], "failed");
    assert_eq!(run["result"]["stopReason"], "launch-error");
    assert!(
        run["error"]
            .as_str()
            .is_some_and(|error| error.contains("agent is not installed"))
    );
    assert_eq!(thread_row(&svc, &run["threadId"]), Value::Null);
    let methods: Vec<_> = requests.try_iter().map(|(method, _)| method).collect();
    assert_eq!(methods, ["getAgentStatuses", "startThread", "closeThread"]);
}

#[test]
fn a_heartbeat_resumes_its_conversation_before_sending() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let mut sends = 0;
    let (svc, _lease, requests) = launching(tmp.path(), move |method| {
        if method == "sendThreadInput" {
            sends += 1;
            if sends == 1 {
                return Err("Unknown thread session: t");
            }
        }
        Ok(json!({}))
    });
    add_target(&svc, tmp.path(), false);
    add_due(&svc, heartbeat());

    assert_eq!(svc.tick_schedules_once(now_ms()).expect("tick").launched, 1);

    assert_eq!(run(&svc)["threadId"], "t");
    assert_eq!(thread_row(&svc, &json!("t"))["title"], "Kept");
    let requests: Vec<_> = requests.try_iter().collect();
    let methods: Vec<_> = requests.iter().map(|(method, _)| method.as_str()).collect();
    assert_eq!(
        methods,
        [
            "getAgentStatuses",
            "sendThreadInput",
            "startThread",
            "sendThreadInput"
        ]
    );
    let resume = &requests[2].1;
    assert_eq!(resume["prompt"], "");
    assert_eq!(resume["sessionRef"]["providerSessionId"], "saved");
    assert_eq!(requests[3].1["prompt"], "Check");
}

#[test]
fn a_heartbeat_ignores_its_conversation_while_that_reopens() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease, _requests) = launching(tmp.path(), |_| Ok(json!({})));
    add_target(&svc, tmp.path(), false);
    add_due(&svc, heartbeat());
    svc.tick_schedules_once(now_ms()).expect("tick");
    let run_id = run(&svc)["id"].as_str().expect("id").to_owned();
    let report = |status: &str| {
        svc.handle_schedule_bus_event(&json!({
            "type": "thread-state", "threadId": "t", "status": status, "attention": "none",
        }));
    };

    svc.set_schedule_run_resuming(&run_id, true);
    report("working");
    report("idle");
    assert_eq!(run(&svc)["status"], "running");

    svc.set_schedule_run_resuming(&run_id, false);
    report("working");
    report("idle");
    assert_eq!(run(&svc)["status"], "succeeded");
}

#[test]
fn a_heartbeat_leaves_an_unusable_target_alone() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease, requests) = launching(tmp.path(), |_| Ok(json!({})));
    add_target(&svc, tmp.path(), true);
    add_due(&svc, heartbeat());

    assert_eq!(svc.tick_schedules_once(now_ms()).expect("tick").failed, 1);

    let run = run(&svc);
    assert_eq!(run["result"]["stopReason"], "configuration-error");
    assert_eq!(run["error"], "The heartbeat conversation is archived.");
    assert_eq!(thread_row(&svc, &json!("t"))["title"], "Kept");
    assert_eq!(requests.try_iter().count(), 0);
}
