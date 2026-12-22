#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use super::*;
use crate::durable::tests::test_services;

const DUE: &str = "2026-01-01T12:00:00.000Z";

fn due_task(id: &str, recurrence: Value) -> Value {
    json!({
        "id": id,
        "name": "Nightly",
        "prompt": "Check status",
        "agentKind": "codex",
        "config": { "model": "m" },
        "recurrence": recurrence,
        "enabled": true,
        "nextRunAt": DUE,
        "createdAt": "2020-01-01T00:00:00.000Z",
        "updatedAt": "2020-01-01T00:00:00.000Z"
    })
}

fn stored(svc: &DurableServices, id: &str) -> Value {
    svc.db.schedule(id).expect("read").expect("schedule")
}

fn run_count(svc: &DurableServices) -> usize {
    svc.db
        .execute_op("read_schedule_inbox", &json!({ "filter": "all" }))
        .expect("inbox")
        .as_array()
        .expect("runs")
        .len()
}

#[test]
fn a_one_time_schedule_launches_once_and_is_disabled() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    svc.db
        .upsert_schedule(
            &due_task("once", json!({"kind":"once","runAt":DUE})),
            &svc.events,
        )
        .expect("upsert");
    let now = parse_iso_ms(DUE).expect("due") + 500;

    svc.tick_schedules_once(now).expect("first tick");
    let task = stored(&svc, "once");
    assert_eq!(task["enabled"], false);
    assert_eq!(task["nextRunAt"], Value::Null);

    let again = svc.tick_schedules_once(now + 60_000).expect("second tick");
    assert_eq!((again.launched, again.failed, again.skipped), (0, 0, 0));
    assert_eq!(run_count(&svc), 1);
}

#[test]
fn a_fired_one_time_row_left_due_by_an_older_host_does_not_launch() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let mut task = due_task("old", json!({"kind":"once","runAt":DUE}));
    task["lastRunAt"] = json!("2026-01-01T12:00:00.400Z");
    svc.db.upsert_schedule(&task, &svc.events).expect("upsert");

    let tick = svc
        .tick_schedules_once(parse_iso_ms(DUE).expect("due") + 90_000)
        .expect("tick");

    assert_eq!((tick.launched, tick.failed, tick.skipped), (0, 0, 1));
    assert_eq!(stored(&svc, "old")["enabled"], false);
    assert_eq!(run_count(&svc), 0);
}

#[test]
fn an_interval_stays_anchored_to_the_time_it_was_due() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    let every = json!({"kind":"interval","every":7,"unit":"minutes"});
    svc.db
        .upsert_schedule(&due_task("interval", every), &svc.events)
        .expect("upsert");

    svc.tick_schedules_once(now_ms()).expect("tick");

    let next = stored(&svc, "interval")["nextRunAt"]
        .as_str()
        .and_then(parse_iso_ms)
        .expect("next run");
    assert_eq!((next - parse_iso_ms(DUE).expect("due")) % (7 * 60_000), 0);
    assert!(next > now_ms());
}

#[test]
fn a_recurrence_that_cannot_be_read_stops_the_schedule_without_launching() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let (svc, _lease) = test_services(tmp.path());
    svc.db
        .upsert_schedule(
            &due_task("bad", json!({"kind":"daily","hour":9})),
            &svc.events,
        )
        .expect("upsert");

    let tick = svc.tick_schedules_once(now_ms()).expect("tick");

    assert_eq!(tick.failed, 1);
    let task = stored(&svc, "bad");
    assert_eq!(task["enabled"], false);
    assert_eq!(task["lastError"], "Invalid schedule recurrence.");
    assert_eq!(run_count(&svc), 0);
}

#[test]
fn enablement_disables_a_schedule_with_nothing_left_to_run() {
    let now = parse_iso_ms("2026-01-01T00:00:00.000Z").expect("now");
    let past = json!({"enabled":true,"recurrence":{"kind":"once","runAt":"2025-01-01T00:00:00Z"}});
    assert_eq!(resolve_enablement(&past, now), Ok((false, Value::Null)));
    let off = json!({"enabled":false,"recurrence":{"kind":"interval","every":5,"unit":"minutes"}});
    assert_eq!(resolve_enablement(&off, now), Ok((false, Value::Null)));
    let on = json!({"enabled":true,"recurrence":{"kind":"interval","every":5,"unit":"minutes"}});
    assert_eq!(
        resolve_enablement(&on, now),
        Ok((true, json!("2026-01-01T00:05:00.000Z")))
    );
}
