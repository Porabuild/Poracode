#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;
use crate::durable::schedule_input::{Automation, MisfirePolicy, RetryPolicy};
use crate::durable::schedule_launch::tests::{add_due, launching};
use crate::durable::tests::test_services;

const AT: &str = "2026-01-01T00:00:00.000Z";

fn settings(change: impl FnOnce(&mut Automation)) -> Value {
    let mut automation = Automation::default();
    change(&mut automation);
    serde_json::to_value(automation).expect("automation")
}

fn retrying() -> Value {
    settings(|automation| {
        automation.retry_policy = RetryPolicy::Fixed {
            max_attempts: 2,
            delay_seconds: 30,
        };
    })
}

/// The schedule's runs, first attempt first.
fn runs(svc: &DurableServices) -> Vec<Value> {
    let rows = svc
        .db
        .execute_op("read_schedule_runs", &json!({"scheduleId": "s"}))
        .expect("runs");
    let mut runs = rows.as_array().cloned().unwrap_or_default();
    runs.sort_by_key(|run| run["attempt"].as_i64());
    runs
}

fn schedule(svc: &DurableServices) -> Value {
    svc.db.schedule("s").expect("read").expect("schedule")
}

fn later(seconds: u64) -> u64 {
    now_ms() + seconds * 1_000
}

/// A supervisor that refuses the first `startThread` it receives.
fn refusing_first_start() -> impl FnMut(&str) -> Result<Value, &'static str> + Send + 'static {
    let mut starts = 0;
    move |method| {
        if method == "startThread" {
            starts += 1;
            if starts == 1 {
                return Err("agent is busy");
            }
        }
        Ok(json!({}))
    }
}

#[test]
fn a_failed_attempt_runs_again_after_its_delay() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease, _requests) = launching(tmp.path(), refusing_first_start());
    add_due(&svc, retrying());

    assert_eq!(svc.tick_schedules_once(now_ms()).expect("tick").failed, 1);
    assert_eq!(runs(&svc)[0]["result"]["stopReason"], "retry-pending");
    assert_eq!(schedule(&svc)["lastStatus"], "running");
    // Neither the delay nor Run now starts a second attempt early.
    assert_eq!(svc.tick_schedules_once(later(1)).expect("tick").launched, 0);
    svc.run_schedule_now("s", ScheduleCaller::Host)
        .expect("run now");
    assert_eq!(runs(&svc).len(), 1);

    assert_eq!(
        svc.tick_schedules_once(later(31)).expect("tick").launched,
        1
    );
    let runs = runs(&svc);
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[0]["result"]["stopReason"], "retry-attempt");
    assert_eq!(runs[1]["status"], "running");
    assert_eq!(runs[1]["trigger"], "retry");
    assert_eq!(runs[1]["attempt"], 2);
}

#[test]
fn cancel_drops_a_pending_retry() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease, _requests) = launching(tmp.path(), refusing_first_start());
    add_due(&svc, retrying());
    svc.tick_schedules_once(now_ms()).expect("tick");
    let run_id = runs(&svc)[0]["id"].as_str().expect("id").to_owned();

    assert!(svc.cancel_schedule_run(&run_id).expect("cancel"));

    assert_eq!(runs(&svc)[0]["result"]["stopReason"], "retry-cancelled");
    assert_eq!(schedule(&svc)["lastStatus"], "cancelled");
    assert_eq!(
        svc.tick_schedules_once(later(31)).expect("tick").launched,
        0
    );
    assert_eq!(runs(&svc).len(), 1);
}

#[test]
fn a_retry_that_may_not_run_leaves_the_schedule_failed() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease, _requests) = launching(tmp.path(), refusing_first_start());
    add_due(&svc, retrying());
    svc.tick_schedules_once(now_ms()).expect("tick");
    let run = lock_unpoisoned(&svc.schedule_state).retries["s"]
        .run
        .clone();
    let failed = Outcome::new("failed", Some("not again"), None);

    svc.end_retry("s", &run, &failed).expect("end");

    assert_eq!(schedule(&svc)["lastStatus"], "failed");
    assert_eq!(schedule(&svc)["lastError"], "not again");
    assert_eq!(runs(&svc)[0]["result"]["stopReason"], "retry-cancelled");
}

#[test]
fn an_unanswered_start_is_never_repeated() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    add_due(&svc, retrying());

    assert_eq!(svc.tick_schedules_once(now_ms()).expect("tick").failed, 1);

    assert_eq!(runs(&svc)[0]["result"]["stopReason"], "launch-error");
    assert_eq!(
        svc.tick_schedules_once(later(31)).expect("tick").launched,
        0
    );
    assert_eq!(runs(&svc).len(), 1);
}

#[test]
fn a_run_over_its_time_limit_is_interrupted_and_failed() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease, requests) = launching(tmp.path(), |_| Ok(json!({})));
    add_due(
        &svc,
        settings(|automation| automation.max_runtime_seconds = 60),
    );
    svc.tick_schedules_once(now_ms()).expect("tick");

    svc.expire_schedule_runs(later(30));
    assert_eq!(runs(&svc)[0]["status"], "running");
    svc.expire_schedule_runs(later(61));

    let run = &runs(&svc)[0];
    assert_eq!(run["status"], "failed");
    assert_eq!(run["result"]["stopReason"], "time-limit");
    assert!(
        requests
            .try_iter()
            .any(|(method, _)| method == "interruptThread")
    );
}

#[test]
fn stop_rules_disable_the_schedule_unless_it_was_edited() {
    for edited in [false, true] {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease, _requests) = launching(tmp.path(), |_| Ok(json!({})));
        svc.db
            .upsert_schedule(
                &json!({
                    "id": "s", "name": "Hourly", "prompt": "Check", "agentKind": "codex",
                    "config": {"model": "m"},
                    "recurrence": {"kind": "hourly", "minute": 0},
                    "automation": settings(|automation| automation.stop_on_error = true),
                    "enabled": true, "nextRunAt": AT, "createdAt": AT, "updatedAt": AT
                }),
                &svc.events,
            )
            .expect("save schedule");
        svc.tick_schedules_once(now_ms()).expect("tick");
        if edited {
            svc.update_schedule(
                "s",
                &json!({
                    "name": "Renamed", "prompt": "Check", "agentKind": "codex",
                    "config": {"model": "m"},
                    "recurrence": {"kind": "hourly", "minute": 0},
                    "enabled": true
                }),
                ScheduleCaller::Host,
            )
            .expect("edit");
        }

        svc.expire_schedule_runs(later(3_601));

        assert_eq!(schedule(&svc)["lastStatus"], "failed");
        assert_eq!(schedule(&svc)["enabled"], edited);
    }
}

#[test]
fn a_missed_run_is_recorded_and_skipped() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease, requests) = launching(tmp.path(), |_| Ok(json!({})));
    add_due(
        &svc,
        settings(|automation| automation.misfire_policy = MisfirePolicy::Skip),
    );

    assert_eq!(svc.tick_schedules_once(now_ms()).expect("tick").skipped, 1);

    let run = &runs(&svc)[0];
    assert_eq!(run["status"], "skipped");
    assert_eq!(run["result"]["stopReason"], "misfire-policy");
    assert_eq!(run["threadId"], "schedule:s");
    assert_eq!(schedule(&svc)["lastStatus"], "skipped");
    assert_eq!(schedule(&svc)["enabled"], false);
    assert_eq!(requests.try_iter().count(), 0);
}

#[test]
fn shutdown_records_the_runs_it_cannot_finish() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease, _requests) = launching(tmp.path(), |_| Ok(json!({})));
    add_due(&svc, retrying());
    svc.tick_schedules_once(now_ms()).expect("tick");

    svc.shutdown();

    let runs = runs(&svc);
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0]["status"], "interrupted");
    assert_eq!(runs[0]["result"]["stopReason"], "host-shutdown");
    assert_eq!(schedule(&svc)["lastStatus"], "interrupted");
}

#[test]
fn startup_closes_orphan_runs_and_keeps_a_missed_run_due() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    svc.db
        .upsert_schedule(
            &json!({
                "id": "s", "name": "Hourly", "prompt": "Check", "agentKind": "codex",
                "config": {"model": "m"},
                "recurrence": {"kind": "hourly", "minute": 0},
                "enabled": true, "nextRunAt": AT, "lastStatus": "running",
                "createdAt": AT, "updatedAt": AT
            }),
            &svc.events,
        )
        .expect("save schedule");
    svc.db
        .execute_op(
            "insert_schedule_run",
            &json!({"run": {
                "id": "r", "scheduleId": "s", "threadId": "t", "startedAt": AT,
                "status": "running"
            }}),
        )
        .expect("orphan run");

    svc.recover_schedules().expect("recover");

    assert_eq!(runs(&svc)[0]["status"], "interrupted");
    assert_eq!(runs(&svc)[0]["result"]["stopReason"], "interrupted");
    assert_eq!(schedule(&svc)["lastStatus"], "interrupted");
    assert_eq!(schedule(&svc)["nextRunAt"], AT);
}

#[test]
fn startup_turns_off_a_schedule_whose_end_passed() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let mut automation = serde_json::to_value(Automation::default()).expect("automation");
    automation["endsAt"] = json!(AT);
    svc.db
        .upsert_schedule(
            &json!({
                "id": "s", "name": "Hourly", "prompt": "Check", "agentKind": "codex",
                "config": {"model": "m"},
                "recurrence": {"kind": "hourly", "minute": 0},
                "enabled": true, "nextRunAt": "2999-01-01T00:00:00.000Z",
                "lastStatus": "never", "automation": automation,
                "createdAt": AT, "updatedAt": AT
            }),
            &svc.events,
        )
        .expect("save schedule");

    svc.recover_schedules().expect("recover");

    assert_eq!(schedule(&svc)["enabled"], false);
    assert_eq!(schedule(&svc)["nextRunAt"], Value::Null);
}
