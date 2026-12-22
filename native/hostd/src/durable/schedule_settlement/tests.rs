#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;
use crate::durable::tests::test_services;

const AT: &str = "2026-01-01T00:00:00.000Z";

/// A schedule with one run in flight on thread `t`, which already has one item.
fn running(dir: &Path) -> (Arc<DurableServices>, crate::ownership::OwnerLease) {
    let (svc, lease) = test_services(dir);
    svc.db
        .upsert_schedule(
            &json!({
                "id": "s", "name": "S", "prompt": "Run", "agentKind": "codex", "config": {},
                "recurrence": {"kind": "interval", "every": 60, "unit": "minutes"},
                "enabled": true, "createdAt": AT, "updatedAt": AT
            }),
            &svc.events,
        )
        .expect("save schedule");
    rusqlite::Connection::open(dir.join("state.sqlite"))
        .expect("second connection")
        .execute_batch(&format!(
            "INSERT INTO projects (id,name,location_kind,location_path,created_at)
               VALUES ('p','P','posix','/tmp/p','{AT}');
             INSERT INTO threads (id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
               VALUES ('t','p','T','codex','{{}}','inactive','none','{AT}','{AT}');
             INSERT INTO thread_runtime_items (thread_id,item_id,position,type,state,payload,streams)
               VALUES ('t','old',0,'assistant_message','completed',
                       '{{\"content\":[{{\"kind\":\"text\",\"text\":\"earlier\"}}]}}','{{}}');"
        ))
        .expect("seed thread");
    svc.db
        .execute_op(
            "insert_schedule_run",
            &json!({"run": {
                "id": "r", "scheduleId": "s", "threadId": "t", "startedAt": AT, "status": "running"
            }}),
        )
        .expect("insert run");
    lock_unpoisoned(&svc.schedule_state).in_flight.insert(
        "s".to_owned(),
        ActiveScheduleRun {
            run_id: "r".to_owned(),
            thread_id: "t".to_owned(),
            cursor: 0,
            ..ActiveScheduleRun::default()
        },
    );
    (svc, lease)
}

fn state(svc: &DurableServices, status: &str) {
    svc.handle_schedule_bus_event(
        &json!({"type": "thread-state", "threadId": "t", "status": status}),
    );
}

fn run(svc: &DurableServices) -> Value {
    svc.db
        .execute_op("read_schedule_run", &json!({"id": "r"}))
        .expect("read run")
}

fn schedule(svc: &DurableServices) -> Value {
    svc.db.schedules().expect("schedules")["schedules"][0].clone()
}

#[test]
fn a_successful_run_stores_what_its_own_turn_produced() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = running(tmp.path());
    rusqlite::Connection::open(tmp.path().join("state.sqlite"))
        .expect("second connection")
        .execute_batch(
            r#"INSERT INTO thread_runtime_items
                 (thread_id,item_id,position,type,state,payload,streams) VALUES
                 ('t','file',1,'file_change','completed',
                  '{"path":"a.rs","changeKind":"edit","status":"success"}','{}'),
                 ('t','answer',2,'assistant_message','completed',
                  '{"content":[{"kind":"text","text":"Fixed it."}]}','{}');"#,
        )
        .expect("seed items");

    state(&svc, "working");
    state(&svc, "idle");

    let run = run(&svc);
    assert_eq!(run["status"], "succeeded");
    assert_eq!(run["summary"], "Fixed it.");
    assert_eq!(
        run["result"],
        json!({
            "outcome": "changed-files", "summary": "Fixed it.", "severity": "info",
            "unread": true, "archivedAt": null, "changedFiles": ["a.rs"], "stopReason": null
        })
    );
    let schedule = schedule(&svc);
    assert_eq!(schedule["lastStatus"], "succeeded");
    assert_eq!(schedule["lastResult"], "Fixed it.");
}

#[test]
fn a_run_waits_for_approval_and_then_fails_with_its_turn() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = running(tmp.path());

    state(&svc, "working");
    state(&svc, "needs_approval");
    let waiting = run(&svc);
    assert_eq!(waiting["status"], "waiting-for-approval");
    assert_eq!(waiting["result"]["stopReason"], "approval-required");
    assert_eq!(waiting["result"]["severity"], "warning");
    assert_eq!(schedule(&svc)["lastStatus"], "waiting-for-approval");

    state(&svc, "working");
    let resumed = run(&svc);
    assert_eq!(resumed["status"], "running");
    assert_eq!(resumed["result"], Value::Null);
    assert_eq!(resumed["error"], Value::Null);

    svc.handle_schedule_bus_event(&json!({
        "type": "thread-runtime-events", "threadId": "t",
        "events": [{"type": "turn.completed", "turnId": "a", "state": "failed"}]
    }));
    let failed = run(&svc);
    assert_eq!(failed["status"], "failed");
    assert_eq!(failed["result"]["outcome"], "needs-attention");
    // The item from before the run is not its summary.
    assert_eq!(failed["summary"], Value::Null);
    assert_eq!(schedule(&svc)["lastStatus"], "failed");
}

#[test]
fn a_cancelled_run_stores_a_read_result_once() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = running(tmp.path());

    assert!(svc.cancel_schedule_run("r").expect("cancel"));
    assert!(!svc.cancel_schedule_run("r").expect("cancel again"));
    state(&svc, "error");

    let cancelled = run(&svc);
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(cancelled["result"]["outcome"], "no-findings");
    assert_eq!(cancelled["result"]["unread"], false);
    assert_eq!(cancelled["result"]["archivedAt"], cancelled["completedAt"]);
    assert_eq!(schedule(&svc)["lastStatus"], "cancelled");
}
